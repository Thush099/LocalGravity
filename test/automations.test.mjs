import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildLaunchAgentPlist, deleteAutomation, isSafeAutomationId, normalizeScheduleConfig, recordAutomationFailure, repairLaunchAgents, runOutcome, setAutomationSchedule, stableNodePath, updateAutomationRecord } from '../backend/automations.mjs';
import { loadAutomations, saveAutomations } from '../backend/state/storage.mjs';

test('normalizeScheduleConfig carries allowAutoRun across trigger-time patches', () => {
  const existing = { allowAutoRun: true };
  const rescheduled = normalizeScheduleConfig({ enabled: true, frequency: 'daily', hour: 8 }, existing);
  assert.equal(rescheduled.allowAutoRun, true, 'PATCHing the time must not revoke auto-run');
  assert.equal(
    normalizeScheduleConfig({ enabled: true, allowAutoRun: false }, existing).allowAutoRun,
    false,
    'an explicit false still turns auto-run off'
  );
  assert.equal(normalizeScheduleConfig({ enabled: true }, null).allowAutoRun, false);
});

test('normalizeScheduleConfig keeps enabled across partial schedule patches', () => {
  const existing = { schedule: { enabled: true, frequency: 'daily', hour: 8 } };
  assert.equal(normalizeScheduleConfig({ hour: 10 }, existing).enabled, true);
  assert.equal(normalizeScheduleConfig({ enabled: false }, existing).enabled, false);
  assert.equal(normalizeScheduleConfig({}, null).enabled, false);
});

test('normalizeScheduleConfig floors times and clamps them into launchd-safe ranges', () => {
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 7.5, minute: 61 }).hour, 7);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 7.9, minute: 61 }).minute, 59);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: -4, minute: -1 }).hour, 0);
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 'abc' }).hour, 9, 'a garbage hour falls back to the default trigger');
  assert.equal(normalizeScheduleConfig({ enabled: true }).hour, 9, 'missing hour keeps the 9am default');
  assert.equal(normalizeScheduleConfig({ enabled: true, hour: 0 }).hour, 0, 'midnight stays midnight');
});

test('normalizeScheduleConfig validates frequency and interval', () => {
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'weekly' }).frequency, 'daily');
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'hourly' }).frequency, 'hourly');
  assert.equal(normalizeScheduleConfig({ enabled: true, frequency: 'custom', intervalSeconds: '600' }).intervalSeconds, 600);
  assert.equal(
    normalizeScheduleConfig({ enabled: true, frequency: 'custom', intervalSeconds: 60 }).intervalSeconds,
    300,
    'sub-5-minute intervals clamp to the launchd floor the plist builder enforces'
  );
  assert.equal(normalizeScheduleConfig({ enabled: true, intervalSeconds: 'soon' }).intervalSeconds, undefined);
  assert.equal(normalizeScheduleConfig(null).enabled, false);
});

test('automation ids stay a single path component', () => {
  assert.equal(isSafeAutomationId('auto-1760000000000'), true);
  assert.equal(isSafeAutomationId('nightly.backup_2'), true);
  for (const bad of ['../escape', 'x/../../escape', 'a/b', '..', '.hidden', '', 'a b', 'a\\b', null, 42, 'x'.repeat(81)]) {
    assert.equal(isSafeAutomationId(bad), false, `${JSON.stringify(bad)} must be refused`);
  }
  assert.throws(() => buildLaunchAgentPlist({ id: '../escape' }), /Invalid automation id/);
});

test('a failed scheduled run replaces the previous success record', async () => {
  const id = 'auto-failed-run';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-failure-'));
  const paths = { root, automationsFile: path.join(root, 'automations.json') };
  try {
    await saveAutomations(
      [{ id, name: 'Nightly', prompt: 'x', lastRunAt: '2020-01-01T00:00:00.000Z', lastRunStatus: 'completed' }],
      paths
    );
    const before = Date.now();
    const updated = await recordAutomationFailure(id, paths, 'Ollama is not running\n  retry later');
    assert.equal(updated.lastRunStatus, 'error');
    assert.ok(new Date(updated.lastRunAt).getTime() >= before, 'records the failed attempt time');
    assert.equal(updated.lastRunError, 'Ollama is not running retry later', 'keeps the reason on one line');

    const [stored] = await loadAutomations(paths);
    assert.equal(stored.lastRunStatus, 'error', 'the card reflects the failed attempt, not the old success');
    assert.equal(stored.lastRunAt, updated.lastRunAt);
    assert.equal(stored.lastRunError, updated.lastRunError, 'the card can explain why the run failed');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a failed-run reason is capped, and a recovery clears it', async () => {
  const id = 'auto-failed-reason';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-reason-'));
  const paths = { root, automationsFile: path.join(root, 'automations.json') };
  try {
    await saveAutomations([{ id, name: 'Nightly', prompt: 'x' }], paths);
    const long = await recordAutomationFailure(id, paths, 'x'.repeat(5000));
    assert.equal(long.lastRunError.length, 300, 'a long stack trace must not be stored whole');

    await updateAutomationRecord(id, (cur) => ({ ...cur, lastRunStatus: 'completed', lastRunError: null }), paths);
    const [stored] = await loadAutomations(paths);
    assert.equal(stored.lastRunError, null, 'a later success stops showing the old failure reason');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('updateAutomationRecord refuses to write without the automations lock', async () => {
  const id = 'auto-lock-held';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-lock-'));
  const paths = { root, automationsFile: path.join(root, 'automations.json') };
  const lockPath = `${paths.automationsFile}.lock`;
  try {
    await saveAutomations(
      [{ id, name: 'Nightly', prompt: 'x', lastRunAt: '2020-01-01T00:00:00.000Z', lastRunStatus: 'completed' }],
      paths
    );
    await fs.writeFile(lockPath, 'held by another process');
    await assert.rejects(
      () => updateAutomationRecord(id, (cur) => ({ ...cur, lastRunStatus: 'clobbered' }), paths),
      /Timed out waiting for the automations lock/
    );
    const [stored] = await loadAutomations(paths);
    assert.equal(stored.lastRunStatus, 'completed', 'the timed-out writer must not clobber the record');
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'held by another process', 'the failed writer must not delete the holder lock');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a failed schedule load restores the previous launch agent', async () => {
  const id = 'auto-restore';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-restore-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  const plistPath = path.join(paths.launchAgentsDir, `com.localgravity.${id}.plist`);
  const previousPlist = '<plist version="1.0"><dict><key>Label</key><string>old</string></dict></plist>\n';
  const calls = [];
  try {
    await fs.mkdir(paths.launchAgentsDir, { recursive: true });
    await fs.writeFile(plistPath, previousPlist);
    await saveAutomations(
      [{
        id,
        name: 'Nightly',
        prompt: 'x',
        schedule: { enabled: true, frequency: 'daily', hour: 8, minute: 0 },
        allowAutoRun: false,
      }],
      paths
    );

    const unload = async () => { calls.push('unload'); };
    const load = async () => {
      calls.push('load');
      if (calls.filter((call) => call === 'load').length === 1) {
        throw new Error('launchctl load failed');
      }
    };

    await assert.rejects(
      () => setAutomationSchedule(
        id,
        { enabled: true, frequency: 'daily', hour: 9 },
        paths,
        { unload, load }
      ),
      /launchctl load failed/
    );
    assert.deepEqual(calls, ['unload', 'load', 'unload', 'load'], 'the failed agent is unloaded before the previous one is reloaded');
    assert.equal(await fs.readFile(plistPath, 'utf8'), previousPlist, 'the previous plist is restored');
    const [stored] = await loadAutomations(paths);
    assert.equal(stored.schedule.hour, 8, 'the stored schedule still matches the running agent');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a partial schedule patch keeps an enabled automation enabled', async () => {
  const id = 'auto-partial-schedule';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-partial-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  try {
    await saveAutomations(
      [{
        id,
        name: 'Nightly',
        prompt: 'x',
        schedule: { enabled: true, frequency: 'daily', hour: 8, minute: 0 },
        allowAutoRun: false,
      }],
      paths
    );
    let loads = 0;
    const updated = await setAutomationSchedule(id, { hour: 10 }, paths, {
      unload: async () => {},
      load: async () => { loads += 1; },
    });
    assert.equal(updated.schedule.enabled, true, 'omitting enabled does not disable the schedule');
    assert.equal(updated.schedule.hour, 10);
    assert.equal(updated.schedule.frequency, 'daily');
    assert.equal(loads, 1, 'the new launch agent is loaded');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('setAutomationSchedule applies no launchd changes while the automations lock is held', async () => {
  const id = 'auto-schedule-lock';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-schedule-lock-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  const lockPath = `${paths.automationsFile}.lock`;
  const calls = [];
  try {
    await saveAutomations(
      [{
        id,
        name: 'Nightly',
        prompt: 'x',
        schedule: { enabled: true, frequency: 'daily', hour: 8, minute: 0 },
        allowAutoRun: false,
      }],
      paths
    );
    await fs.writeFile(lockPath, 'held by another process');

    await assert.rejects(
      () => setAutomationSchedule(
        id,
        { enabled: true, frequency: 'daily', hour: 9 },
        paths,
        {
          unload: async () => { calls.push('unload'); },
          load: async () => { calls.push('load'); },
        }
      ),
      /Timed out waiting for the automations lock/
    );
    assert.deepEqual(calls, [], 'the lock must be acquired before the old agent is unloaded');
    assert.equal(await fs.readFile(lockPath, 'utf8'), 'held by another process', 'the failed writer must not delete the holder lock');
    const [stored] = await loadAutomations(paths);
    assert.equal(stored.schedule.hour, 8, 'the stored schedule must be unchanged');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('deleteAutomation removes the launch agent and its record together', async () => {
  const id = 'auto-delete';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-delete-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  const plistPath = path.join(paths.launchAgentsDir, `com.localgravity.${id}.plist`);
  try {
    await fs.mkdir(paths.launchAgentsDir, { recursive: true });
    await fs.writeFile(plistPath, '<plist version="1.0"><dict/></plist>\n');
    await saveAutomations(
      [{
        id,
        name: 'Cleanup',
        prompt: 'x',
        schedule: { enabled: true, frequency: 'daily', hour: 8, minute: 0 },
        allowAutoRun: false,
      }],
      paths
    );

    assert.equal(await deleteAutomation(id, paths), true);
    assert.equal((await loadAutomations(paths)).length, 0, 'the record is removed');
    assert.equal(await fs.stat(plistPath).catch(() => null), null, 'the launch agent is removed');
    assert.equal(await deleteAutomation(id, paths), false, 'deleting a missing automation reports no change');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('setAutomationSchedule refuses an unsafe id before touching launchd files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-id-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  try {
    await fs.writeFile(
      paths.automationsFile,
      JSON.stringify([{ id: 'x/../../escape', name: 'Escape', prompt: 'x' }])
    );
    await assert.rejects(
      () => setAutomationSchedule('x/../../escape', { enabled: false }, paths),
      /Invalid automation id/
    );
    assert.deepEqual(await fs.readdir(paths.launchAgentsDir).catch(() => []), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a run that reports its own error still keeps the reason', () => {
  // The agent loop catches internal failures and returns `status: 'error'` with a message
  // instead of throwing. Treating that as a clean completion cleared the reason and the card
  // showed "error" with nothing to explain it.
  const failed = runOutcome({ status: 'error', error: 'Ollama returned 500\n  while loading' });
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'Ollama returned 500 while loading', 'the reason is kept on one line');

  const completed = runOutcome({ status: 'completed' });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.error, null, 'a completed run clears the previous failure');

  const cancelled = runOutcome({ status: 'cancelled' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.error, null, 'a cancel with no message stores no reason');

  assert.equal(runOutcome({ status: 'error', error: 'x'.repeat(5000) }).error.length, 300);
  assert.equal(runOutcome(undefined).status, 'completed', 'a missing result still reads as completed');
});

/** Run fn in a throwaway home where `launchctl` is a script that prints `stderr` and exits 0. */
async function withFakeLaunchctl(stderr, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-launchctl-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  const bin = path.join(root, 'bin');
  const originalPath = process.env.PATH;
  try {
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'launchctl'), `#!/bin/sh\n[ "$1" = load ] && echo '${stderr}' >&2\nexit 0\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${originalPath || ''}`;
    await fn(paths);
  } finally {
    process.env.PATH = originalPath;
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('a schedule macOS refuses to load is reported, not saved as active', async () => {
  // `launchctl load` exits with 0 even when it fails; only its message says so.
  await withFakeLaunchctl('Load failed: 5: Input/output error', async (paths) => {
    await saveAutomations([{ id: 'refused', name: 'Nightly', prompt: 'x', schedule: { enabled: false } }], paths);
    await assert.rejects(() => setAutomationSchedule('refused', { enabled: true, hour: 9 }, paths), /Load failed: 5/);
    const [stored] = await loadAutomations(paths);
    assert.equal(stored.schedule.enabled, false);
    assert.deepEqual(await fs.readdir(paths.launchAgentsDir), [], 'no launch agent is left behind');
  });
  await withFakeLaunchctl('', async (paths) => {
    await saveAutomations([{ id: 'accepted', name: 'Nightly', prompt: 'x' }], paths);
    assert.equal((await setAutomationSchedule('accepted', { enabled: true, hour: 9 }, paths)).schedule.enabled, true);
  });
});

test('stableNodePath prefers a link that survives an upgrade over the versioned folder', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-node-path-')));
  try {
    const [versioned, other, link, otherLink] = ['node-22.1', 'node-20.1', 'node', 'node-old'].map((n) => path.join(root, n));
    await fs.writeFile(versioned, '');
    await fs.writeFile(other, '');
    await fs.symlink(versioned, link);
    await fs.symlink(other, otherLink);
    assert.equal(await stableNodePath(versioned, [path.join(root, 'missing'), otherLink, link]), link);
    assert.equal(await stableNodePath(versioned, [otherLink]), versioned, 'a link to another Node is not used');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('repairLaunchAgents replaces only a Node path that is gone', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-automation-repair-'));
  const paths = {
    root,
    automationsFile: path.join(root, 'automations.json'),
    launchAgentsDir: path.join(root, 'LaunchAgents'),
  };
  const gone = path.join(root, 'Cellar', 'node', '22.1', 'bin', 'node');
  const plistPath = (id) => path.join(paths.launchAgentsDir, `com.localgravity.${id}.plist`);
  const plist = (id, nodePath) =>
    buildLaunchAgentPlist({ id, nodePath, logDir: root, calendarInterval: { Hour: 7, Minute: 45 } });
  const read = (id) => fs.readFile(plistPath(id), 'utf8');
  const calls = [];
  const launchctl = {
    unload: async (file) => { calls.push(`unload ${path.basename(file)}`); },
    load: async (file) => { calls.push(`load ${path.basename(file)}`); },
  };
  try {
    await fs.mkdir(paths.launchAgentsDir);
    const schedule = { enabled: true, frequency: 'daily', hour: 7, minute: 45 };
    const saved = ['broken', 'working', 'handmade', 'missing'].map((id) => ({ id, name: id, prompt: 'x', schedule }));
    await saveAutomations(saved, paths);
    const handmade = plist('handmade', gone).replace('--automation', '--something-else');
    await fs.writeFile(plistPath('broken'), plist('broken', gone));
    const working = path.join(root, 'Code & Tools', 'node');
    await fs.mkdir(path.dirname(working));
    await fs.symlink(process.execPath, working);
    await fs.writeFile(plistPath('working'), plist('working', working));
    await fs.writeFile(plistPath('handmade'), handmade);
    await fs.writeFile(plistPath('unknown'), plist('unknown', gone));

    assert.deepEqual(await repairLaunchAgents(paths, launchctl), ['broken']);
    assert.equal(await read('broken'), plist('broken', await stableNodePath()), 'only the Node path changes');
    assert.equal(await read('working'), plist('working', working), 'a working schedule is left alone');
    assert.equal(await read('handmade'), handmade, 'a file this app did not write is left alone');
    assert.equal(await read('unknown'), plist('unknown', gone), 'an id without a saved automation is left alone');
    assert.deepEqual(calls, ['unload com.localgravity.broken.plist', 'load com.localgravity.broken.plist']);
    assert.deepEqual(await loadAutomations(paths), saved, 'the saved automations do not change');

    assert.deepEqual(await repairLaunchAgents(paths, launchctl), [], 'a repaired schedule is not touched again');

    // If macOS refuses the repaired file, keep the old one so that the next start tries again.
    await fs.writeFile(plistPath('broken'), plist('broken', gone));
    const refusing = { unload: async () => {}, load: async () => { throw new Error('Load failed'); } };
    assert.deepEqual(await repairLaunchAgents(paths, refusing), []);
    assert.equal(await read('broken'), plist('broken', gone));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
