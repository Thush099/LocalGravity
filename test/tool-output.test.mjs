import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { executeToolCall } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

test('every tool result carries text the model can read', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-output-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const run = (name, args = {}) => executeToolCall({ name, args }, { cwd, paths: getRuntimePaths(path.join(cwd, '.home')) });
  execFileSync('git', ['init', '-q', '-b', 'trunk'], { cwd });

  const clean = await run('git_op', { action: 'status' });
  assert.equal(clean.ok, true);
  assert.match(clean.output, /branch: trunk/);
  assert.match(clean.output, /status: \(none\)/);
  await fs.writeFile(path.join(cwd, 'new.txt'), 'x');
  const dirty = await run('git_op', { action: 'status' });
  assert.match(dirty.output, /\?\? new\.txt/);
  assert.equal(dirty.branch, 'trunk', 'existing fields stay');

  await run('sqlite_query', { db_path: 'a.db', query: 'CREATE TABLE t(a)' });
  const rows = await run('sqlite_query', { db_path: 'a.db', query: 'SELECT 1 AS answer' });
  assert.match(rows.output, /"answer":1/);

  // A failure explains itself instead of reaching the model as "undefined".
  for (const [name, args, expected] of [
    ['git_op', { action: 'nonsense' }, /Unknown git action/],
    ['git_op', { action: 'status', directory: 'missing' }, /does not exist/],
    ['sqlite_query', {}, /db_path and query are required/],
    ['docker_op', { action: 'nonsense' }, /Unknown docker action/],
    ['delegate_task', {}, /task description is required/],
    ['verify_task', { task: 'x' }, /answer is required/],
  ]) {
    const failed = await run(name, args);
    assert.equal(failed.ok, false, name);
    assert.match(failed.output, expected, name);
  }
});
