import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateToolSafety, executeToolCall, generateToolPreview } from '../backend/tools/registry.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

/** A throwaway home with a project in it. The server itself runs somewhere else. */
async function setup(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-cwd-')));
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const project = path.join(home, 'my project');
  await fs.mkdir(path.join(project, 'sub'), { recursive: true });
  await fs.writeFile(path.join(project, 'greet.js'), 'old\n');
  await fs.writeFile(path.join(home, 'home.txt'), 'from home\n');
  return { home, project, paths: getRuntimePaths(path.join(home, '.localgravity')) };
}

test('approvals name the file in the session folder, or in home when none is chosen', async (t) => {
  const { home, project } = await setup(t);
  const write = { name: 'write_file', args: { path: 'greet.js', content: 'new\n' } };
  const move = { name: 'move_file', args: { source: 'greet.js', destination: 'sub/greet.js' } };

  for (const [context, folder] of [[{ cwd: project }, project], [{}, home], [{ cwd: undefined }, home], [{ cwd: '' }, home]]) {
    const gate = (call) => evaluateToolSafety(call, { safetyMode: 'ask', ...context });
    assert.equal(gate(write).reason, `Modify file: ${path.join(folder, 'greet.js')}`);
    assert.equal(gate(move).reason, `Move file: ${path.join(folder, 'greet.js')} -> ${path.join(folder, 'sub/greet.js')}`);
    assert.ok((await generateToolPreview(move, context)).includes(path.join(folder, 'sub/greet.js')));
    assert.ok((await generateToolPreview(write, context)).startsWith(`--- ${path.join(folder, 'greet.js')}`));
  }
  assert.match(await generateToolPreview(write, { cwd: project }), /^-old$/m);
});

test('only paths really inside the skills and knowledge folders skip approval', async (t) => {
  const { home, project, paths } = await setup(t);
  await fs.mkdir(path.join(paths.skillsDir, 'mine'), { recursive: true });
  await fs.symlink(project, path.join(paths.skillsDir, 'linked'));
  const decide = (file, cwd) =>
    evaluateToolSafety(
      { name: 'write_file', args: { path: file, content: 'x' } },
      { safetyMode: 'ask', cwd, skillsDir: paths.skillsDir, knowledgeDir: paths.knowledgeDir }
    ).decision;
  assert.equal(decide('mine/SKILL.md', paths.skillsDir), 'allow');
  assert.equal(decide(path.join(paths.skillsDir, 'mine', 'SKILL.md'), project), 'allow');
  assert.equal(decide(path.join(paths.skillsDir, 'linked', 'greet.js'), project), 'ask');
  assert.equal(decide('mine/SKILL.md', project), 'ask');
  assert.equal(decide(path.relative('/', path.join(paths.skillsDir, 'mine', 'x.md')), home), 'ask');
});

test('tools resolve relative paths in the session folder, or in home when none is chosen', async (t) => {
  const { home, project, paths } = await setup(t);
  const inHome = await executeToolCall({ name: 'read_file', args: { path: 'home.txt' } }, { paths });
  assert.match(inHome.output, /from home/);
  const listed = await executeToolCall({ name: 'list_dir', args: {} }, { paths });
  assert.match(listed.output, /home\.txt/);

  const pwd = async (args, context) => (await executeToolCall({ name: 'run_command', args: { command: 'pwd', ...args } }, { paths, ...context })).output;
  assert.ok((await pwd({ cwd: 'sub' }, { cwd: project })).includes(path.join(project, 'sub')));
  assert.ok((await pwd({}, {})).includes(home));

  execFileSync('git', ['init', '-q'], { cwd: path.join(project, 'sub') });
  const status = await executeToolCall({ name: 'git_op', args: { action: 'status', directory: '~/my project/sub' } }, { paths, cwd: home });
  assert.equal(status.ok, true);
});

test('a path that cannot be looked at still gets a decision', () => {
  const long = 'x'.repeat(2000);
  for (const [name, args] of [
    ['run_command', { command: `cd ${long} && ls` }],
    ['move_file', { source: 'a', destination: long }],
  ]) {
    assert.equal(evaluateToolSafety({ name, args }, { safetyMode: 'ask' }).decision, 'ask');
  }
});
