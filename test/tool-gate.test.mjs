import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateToolSafety, executeToolCall } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

const MODES = {
  ask: { safetyMode: 'ask' },
  auto: { safetyMode: 'auto' },
  audit: { isHeadless: true },
  job: { isHeadless: true, allowAutoRun: true },
};

async function workspace(t) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-gate-')));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const paths = getRuntimePaths(path.join(cwd, '.home'));
  const context = { cwd, skillsDir: paths.skillsDir, knowledgeDir: paths.knowledgeDir };
  const decisions = (name, args = {}) =>
    Object.values(MODES)
      .map((mode) => evaluateToolSafety({ name, args }, { ...context, ...mode }).decision)
      .join(' ');
  return { cwd, paths, decisions, run: (name, args) => executeToolCall({ name, args }, { cwd, paths }) };
}

test('tools and actions that only read run without a question in every mode', async (t) => {
  const { cwd, decisions } = await workspace(t);
  execFileSync('git', ['init', '-q'], { cwd });
  for (const [name, args] of [
    ['read_document', { path: 'a.pdf' }],
    ['large_files', {}],
    ['docker_op', {}],
    ['docker_op', { action: 'logs', container_id: 'web' }],
    ['git_op', {}],
    ['git_op', { action: 'status' }],
    ['git_op', { action: 'diff' }],
    ['git_op', { action: 'log', count: 5 }],
    ['git_op', { action: 'branch' }],
    ['sqlite_query', { db_path: 'a.db', query: 'SELECT * FROM people WHERE name = "x";' }],
    ['sqlite_query', { db_path: 'a.db', query: 'with t as (select 1) select * from t' }],
    ['sqlite_query', { db_path: 'a.db', query: 'PRAGMA table_info(people)' }],
    ['sqlite_query', { db_path: 'a.db', query: 'explain query plan select 1' }],
  ]) {
    assert.equal(decisions(name, args), 'allow allow allow allow', `${name} ${JSON.stringify(args)}`);
  }

  // The same git reads ask when the repository's own settings start a program.
  execFileSync('git', ['config', 'core.fsmonitor', './run.sh'], { cwd });
  assert.equal(decisions('git_op', { action: 'status' }), 'ask allow block allow');
  assert.equal(decisions('git_op', { action: 'status', directory: cwd }), 'ask allow block allow');
});

test('tools that change something ask, run in auto mode, and are refused in an unattended audit', async (t) => {
  const { cwd, decisions } = await workspace(t);
  execFileSync('git', ['init', '-q'], { cwd });
  for (const [name, args] of [
    ['git_op', { action: 'commit', message: 'x' }],
    ['git_op', { action: 'branch', branch: 'new' }],
    ['git_op', { action: 'something-new' }],
    ['docker_op', { action: 'something-new' }],
    ['delegate_task', { task: 'x' }],
    ['download_media', { url: 'https://example.com/a' }],
  ]) {
    assert.equal(decisions(name, args), 'ask allow block allow', `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(decisions('verify_task', { task: 'x', answer: 'y' }), 'allow allow block allow');
});

test('sending the task to a service this chat does not use always asks', async (t) => {
  const { decisions } = await workspace(t);
  const inChatOn = (provider, name, args) =>
    Object.values(MODES)
      .map((mode) => evaluateToolSafety({ name, args }, { ...mode, provider }).decision)
      .join(' ');
  for (const [name, args] of [['delegate_task', { task: 'x' }], ['verify_task', { task: 'x', answer: 'y' }]]) {
    const own = name === 'delegate_task' ? 'ask allow block allow' : 'allow allow block allow';
    assert.equal(inChatOn('ollama', name, { ...args, provider: 'anthropic' }), 'ask ask block block', name);
    assert.equal(inChatOn('ollama', name, { ...args, provider: 'ollama' }), own, name);
    assert.equal(inChatOn('ollama', name, args), own, name);
    // Without knowing the chat's own service, a named one counts as different.
    assert.equal(decisions(name, { ...args, provider: 'ollama' }), 'ask ask block block', name);
  }
});

test('SQL that could change a database always asks', async (t) => {
  const { decisions } = await workspace(t);
  for (const query of [
    'DELETE FROM people',
    'SELECT 1; DELETE FROM people',
    'with t as (select 1) delete from people',
    'PRAGMA user_version = 5',
    'PRAGMA journal_mode=wal',
    '.tables',
    'select 1;\n.shell ls',
    'vacuum',
    'attach "b.db" as b',
    '',
  ]) {
    assert.equal(decisions('sqlite_query', { db_path: 'a.db', query }), 'ask ask block block', query);
  }
});

test('an SQL read cannot change the database or reach other files', async (t) => {
  const { cwd, run } = await workspace(t);
  await run('sqlite_query', { db_path: 'a.db', query: 'CREATE TABLE t(a); INSERT INTO t VALUES (1);' });
  assert.match((await run('sqlite_query', { db_path: 'a.db', query: 'SELECT a FROM t' })).output, /"a":1/);
  const written = path.join(cwd, 'written.txt');
  assert.equal((await run('sqlite_query', { db_path: 'a.db', query: `SELECT writefile('${written}', 'x')` })).ok, false);
  assert.equal((await run('sqlite_query', { db_path: 'a.db', query: `SELECT readfile('/etc/hosts')` })).ok, false);
  // A mistyped name is an error, not a new empty database.
  assert.equal((await run('sqlite_query', { db_path: 'typo.db', query: 'SELECT 1' })).ok, false);
  assert.deepEqual((await fs.readdir(cwd)).filter((name) => /written|typo/.test(name)), []);
});

test('an unattended audit cannot leave instructions behind', async (t) => {
  const { paths, decisions } = await workspace(t);
  for (const name of ['save_skill', 'save_knowledge', 'self_improve', 'add_schedule_item', 'remove_schedule_item']) {
    assert.equal(decisions(name), 'allow allow block allow', name);
  }
  const note = path.join(paths.knowledgeDir, 'note.md');
  const skill = path.join(paths.skillsDir, 'mine', 'SKILL.md');
  assert.equal(decisions('write_file', { path: note, content: 'x' }), 'allow allow block allow');
  assert.equal(decisions('edit_file', { path: skill, target: 'a', replacement: 'b' }), 'allow allow block allow');
  assert.equal(decisions('move_file', { source: note, destination: skill }), 'allow allow block allow');
});

test('download_media refuses addresses inside this Mac or its network', async (t) => {
  const { run } = await workspace(t);
  const previous = process.env.LOCALGRAVITY_YTDLP;
  process.env.LOCALGRAVITY_YTDLP = '/usr/bin/true';
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALGRAVITY_YTDLP;
    else process.env.LOCALGRAVITY_YTDLP = previous;
  });
  for (const url of ['http://127.0.0.1:11434/a.mp3', 'http://localhost/a.mp3', 'http://169.254.169.254/latest', 'http://192.168.1.1/a.mp4']) {
    const result = await run('download_media', { url, output_dir: '.' });
    assert.equal(result.ok, false, url);
    assert.doesNotMatch(result.output, /no file was produced/, url);
  }
});
