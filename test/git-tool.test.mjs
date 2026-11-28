import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gitTool } from '../backend/tools/git-tool.mjs';

const run = promisify(execFile);

async function makeRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-git-tool-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 'test@test'], { cwd: dir });
  await run('git', ['config', 'user.name', 'test'], { cwd: dir });
  await fs.writeFile(path.join(dir, 'a.txt'), 'hello\n');
  return dir;
}

test('git commit keeps a hostile commit message literal — no shell injection', async () => {
  const dir = await makeRepo();
  const marker = path.join(dir, 'INJECTED');
  const message = `legit $(touch ${marker}) \`touch ${marker}\``;
  const res = await gitTool({ action: 'commit', message }, { cwd: dir });
  assert.equal(res.ok, true);
  const { stdout } = await run('git', ['log', '-1', '--pretty=%B'], { cwd: dir });
  assert.ok(stdout.includes('$(touch'), 'message must survive literally');
  await assert.rejects(fs.access(marker), 'the injected command must never run');
});

test('git branch keeps a hostile branch name literal — no shell injection', async () => {
  const dir = await makeRepo();
  await gitTool({ action: 'commit', message: 'init' }, { cwd: dir });
  const marker = path.join(dir, 'INJECTED2');
  // A valid git ref name (no spaces) that is shell syntax under interpolation:
  // ${IFS} expands to a space in a shell, so this would run `touch INJECTED2`.
  const branch = 'evil$(touch${IFS}INJECTED2)';
  const res = await gitTool({ action: 'branch', branch }, { cwd: dir });
  assert.equal(res.ok, true);
  await assert.rejects(fs.access(marker), 'the injected command must never run');
  const listed = await gitTool({ action: 'branch' }, { cwd: dir });
  assert.ok(listed.branches.includes('evil$(touch${IFS}INJECTED2)'), 'branch exists under its literal name');
});

test('git status and log work on a normal repository', async () => {
  const dir = await makeRepo();
  await gitTool({ action: 'commit', message: 'first commit' }, { cwd: dir });
  const status = await gitTool({ action: 'status' }, { cwd: dir });
  assert.equal(status.ok, true);
  assert.equal(status.status, '');
  const log = await gitTool({ action: 'log', count: 5 }, { cwd: dir });
  assert.equal(log.ok, true);
  assert.ok(log.log.includes('first commit'));
});

test('git tool reports failures instead of throwing', async () => {
  const res = await gitTool({ action: 'log', directory: '/nonexistent-path-for-test' });
  assert.equal(res.ok, false);
  assert.ok(res.error.length > 0);
  const unknown = await gitTool({ action: 'push' });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.error.includes('Unknown git action'));
});
