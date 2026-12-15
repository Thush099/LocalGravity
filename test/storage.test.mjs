import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRepoPath, getRuntimePaths } from '../backend/state/paths.mjs';
import {
  atomicWriteJson,
  readJsonSafe,
  loadConfig,
  saveConfig,
  saveSession,
  loadSession,
  listSessions,
  MAX_LISTED_SESSIONS,
  deleteSession,
  saveAutomations,
  loadAutomations,
} from '../backend/state/storage.mjs';

test('storage persists config with 0600 mode, isolates sessions, and handles concurrent atomic writes', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-store-'));
  const paths = getRuntimePaths(tmpHome);

  assert.equal(paths.knowledgeDir, path.join(tmpHome, 'knowledge'));
  assert.ok(getRepoPath());

  const cfg = await loadConfig(paths);
  assert.equal(cfg.provider, 'ollama');
  assert.equal(cfg.model, 'qwen3.5:4b');
  assert.equal(cfg.numCtx, 8192);
  assert.equal(cfg.thinking, false);
  assert.equal(cfg.safetyMode, 'ask');

  const updated = await saveConfig(
    {
      apiKeys: { openrouter: 'sk-test-123', gemini: 'gem-key' },
      thinking: false,
    },
    paths
  );
  assert.equal(updated.apiKeys.openrouter, 'sk-test-123');
  assert.equal(updated.apiKeys.gemini, 'gem-key');
  const stat = await fs.stat(paths.configFile);
  assert.equal(stat.mode & 0o777, 0o600);

  await saveSession(
    {
      id: 'sess-1',
      title: 'Test session',
      updatedAt: '2026-11-17T10:00:00Z',
      messages: [{ role: 'user', content: 'hello' }],
    },
    paths
  );
  const loaded = await loadSession('sess-1', paths);
  assert.equal(loaded.title, 'Test session');
  assert.equal((await listSessions(paths)).length, 1);

  await assert.rejects(() => saveSession({ id: '../bad', title: 'Bad', messages: [] }, paths));

  await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      saveAutomations(
        [{ id: `auto-${i}`, name: `Job ${i}`, prompt: 'audit', allowAutoRun: false }],
        paths
      )
    )
  );
  const autos = await loadAutomations(paths);
  assert.equal(autos.length, 1);
  assert.match(autos[0].id, /^auto-\d+$/);

  await fs.writeFile(paths.automationsFile, '{broken json');
  assert.deepEqual(await readJsonSafe(paths.automationsFile, []), []);
  assert.equal(await deleteSession('sess-1', paths), true);
  assert.equal(await loadSession('sess-1', paths), null);

  await fs.rm(tmpHome, { recursive: true, force: true });
});

test('saveConfig preserves malformed config before replacing it', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-config-recovery-'));
  const paths = getRuntimePaths(tmpHome);
  const malformed = '{"apiKeys":{"openrouter":"sk-test-preserved"}';
  try {
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(paths.configFile, malformed, { encoding: 'utf8', mode: 0o600 });

    const loaded = await loadConfig(paths);
    assert.equal(loaded.provider, 'ollama', 'malformed config still falls back to defaults');
    await saveConfig({ thinking: true }, paths);

    const backupNames = (await fs.readdir(paths.root)).filter((name) => name.startsWith('config.json.corrupt-'));
    assert.equal(backupNames.length, 1, 'the overwritten config must have one recovery copy');
    const backupPath = path.join(paths.root, backupNames[0]);
    assert.equal(await fs.readFile(backupPath, 'utf8'), malformed, 'the exact malformed bytes are preserved');
    assert.equal((await fs.stat(backupPath)).mode & 0o777, 0o600, 'recovery copy stays owner-only');
    assert.equal(JSON.parse(await fs.readFile(paths.configFile, 'utf8')).thinking, true);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('saveConfig preserves invalid UTF-8 config bytes before replacing them', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-config-encoding-'));
  const paths = getRuntimePaths(tmpHome);
  const malformed = Buffer.concat([
    Buffer.from('{"apiKeys":{"openrouter":"'),
    Buffer.from([0xff]),
    Buffer.from('"}}'),
  ]);
  try {
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(paths.configFile, malformed, { mode: 0o600 });

    await saveConfig({ thinking: true }, paths);

    const backupNames = (await fs.readdir(paths.root)).filter((name) => name.startsWith('config.json.corrupt-'));
    assert.equal(backupNames.length, 1);
    assert.deepEqual(await fs.readFile(path.join(paths.root, backupNames[0])), malformed);
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('saveConfig refuses to replace malformed config when its recovery copy cannot be created', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-config-recovery-failure-'));
  const paths = getRuntimePaths(tmpHome);
  const malformed = Buffer.from('{"settings":');
  const originalOpen = fs.open;
  fs.open = async (file, ...args) => {
    if (file.startsWith(`${paths.configFile}.corrupt-`)) {
      const error = new Error('recovery copy denied');
      error.code = 'EACCES';
      throw error;
    }
    return originalOpen(file, ...args);
  };
  try {
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(paths.configFile, malformed, { mode: 0o600 });

    await assert.rejects(() => saveConfig({ thinking: true }, paths), /recovery copy denied/);
    assert.deepEqual(await fs.readFile(paths.configFile), malformed, 'the malformed source must remain unchanged');
    assert.equal((await fs.readdir(paths.root)).some((name) => name.startsWith('config.json.corrupt-')), false);
  } finally {
    fs.open = originalOpen;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('saveConfig preserves concurrent updates to separate settings', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-config-race-'));
  const paths = getRuntimePaths(tmpHome);
  const originalStat = fs.stat;
  let configStatCalls = 0;
  let releaseConfigStats;
  const configStatsReady = new Promise((resolve) => {
    releaseConfigStats = resolve;
  });
  const fallbackTimer = setTimeout(releaseConfigStats, 25);
  fs.stat = async (file, ...args) => {
    if (file !== paths.configFile || configStatCalls >= 2) return originalStat(file, ...args);
    configStatCalls += 1;
    let stat;
    let error;
    try {
      stat = await originalStat(file, ...args);
    } catch (err) {
      error = err;
    }
    if (configStatCalls === 2) {
      clearTimeout(fallbackTimer);
      releaseConfigStats();
    }
    await configStatsReady;
    if (error) throw error;
    return stat;
  };
  try {
    await Promise.all([
      saveConfig({ thinking: true, apiKeys: { openrouter: 'first-key' } }, paths),
      saveConfig({ safetyMode: 'off', apiKeys: { anthropic: 'second-key' } }, paths),
    ]);

    const config = await loadConfig(paths);
    assert.equal(config.thinking, true);
    assert.equal(config.safetyMode, 'off');
    assert.deepEqual(config.apiKeys, { openrouter: 'first-key', anthropic: 'second-key' });
  } finally {
    clearTimeout(fallbackTimer);
    releaseConfigStats();
    fs.stat = originalStat;
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('listSessions caps its response at MAX_LISTED_SESSIONS', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-session-cap-'));
  const paths = getRuntimePaths(tmpHome);
  await fs.mkdir(paths.sessionsDir, { recursive: true });
  for (let i = 0; i < 305; i += 1) {
    await fs.writeFile(
      path.join(paths.sessionsDir, `cap-${i}.json`),
      JSON.stringify({
        id: `cap-${i}`,
        title: `Session ${i}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
        messages: [],
      }),
      'utf8'
    );
  }
  const list = await listSessions(paths);
  assert.equal(list.length, MAX_LISTED_SESSIONS);
  // Most recent sessions sort first.
  assert.equal(list[0].id, 'cap-304');
  await fs.rm(tmpHome, { recursive: true, force: true });
});

test('schedule notifications stay off unless the user opts in', async () => {
  const paths = getRuntimePaths();
  const cfg = await loadConfig(paths);
  assert.equal(typeof cfg.agendaNotifications, 'boolean');
  const { DEFAULT_CONFIG } = await import('../backend/state/storage.mjs');
  assert.equal(DEFAULT_CONFIG.agendaNotifications, false, 'default config must not notify unasked');
});