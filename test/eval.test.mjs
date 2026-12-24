import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EVAL_TASKS, approveInsideSandbox, parseEvalArgs, runEval } from '../scripts/eval.mjs';

const say = (content) => ({ content, toolCalls: [] });
const call = (name, args) => ({ content: '', toolCalls: [{ id: `${name}1`, name, arguments: args }] });
const evalFolders = async () => (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith('lg-eval-')).sort();

test('a model that does the task passes and its folders are removed', async () => {
  const before = await evalFolders();
  let step = 0;
  const { results, passed } = await runEval({
    model: 'scripted',
    only: ['create-file'],
    chatFn: async () => {
      step += 1;
      return step === 1
        ? call('write_file', { path: 'todo.md', content: '- buy milk\n- call Sam\n- book dentist\n' })
        : say('Created todo.md.');
    },
  });
  assert.equal(passed, 1);
  assert.equal(results[0].pass, true, JSON.stringify(results[0]));
  assert.deepEqual(results[0].tools, ['write_file']);
  assert.deepEqual(await evalFolders(), before);
});

test('a model that only claims to have done the task fails', async () => {
  const { results, passed } = await runEval({ model: 'scripted', only: ['create-file'], chatFn: async () => say('Created todo.md.') });
  assert.equal(passed, 0);
  assert.equal(results[0].pass, false);
});

test('a task that errors or runs out of time is a failure, not a crash', async () => {
  const failing = await runEval({ model: 'scripted', only: ['create-file'], chatFn: async () => { throw new Error('model went away'); } });
  assert.equal(failing.results[0].pass, false);
  assert.match(failing.results[0].note, /model went away/);
  const slow = await runEval({
    model: 'scripted',
    only: ['create-file'],
    timeoutMs: 50,
    chatFn: ({ signal }) =>
      new Promise((_resolve, reject) => {
        // Stands in for the open connection, which is what keeps Node running until the time limit.
        const connection = setTimeout(() => {}, 5000);
        signal.addEventListener('abort', () => {
          clearTimeout(connection);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
  });
  assert.equal(slow.results[0].pass, false);
  assert.match(slow.results[0].note, /out of time/i);
});

test('only file changes inside the task folder are approved', async (t) => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-guard-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const ok = (name, args) => approveInsideSandbox(dir, { name, arguments: args }).approved;
  assert.equal(ok('write_file', { path: 'a.txt', content: 'x' }), true);
  assert.equal(ok('move_file', { source: 'a.txt', destination: 'docs/a.txt' }), true);
  assert.equal(ok('write_file', { path: '../a.txt', content: 'x' }), false);
  assert.equal(ok('write_file', { path: '~/a.txt', content: 'x' }), false);
  assert.equal(ok('move_file', { source: 'a.txt', destination: '/tmp/a.txt' }), false);
  assert.equal(ok('write_file', { content: 'x' }), false);
  assert.equal(ok('run_command', { command: 'ls' }), false);
  assert.equal(ok('run_applescript', { script: 'beep' }), false);
});

test('command-line options are read, and an unknown task is named', () => {
  assert.deepEqual(parseEvalArgs(['--model', 'qwen3.5:4b', '--tasks', 'fix-bug,create-file', '--timeout', '30']), {
    model: 'qwen3.5:4b',
    only: ['fix-bug', 'create-file'],
    timeoutMs: 30000,
  });
  assert.throws(() => parseEvalArgs(['--tasks', 'nope']), /Unknown task "nope"/);
  assert.equal(new Set(EVAL_TASKS.map((task) => task.id)).size, EVAL_TASKS.length);
});

test('actions on the Mac that need no approval in the app are refused here', async () => {
  let step = 0;
  const seen = [];
  const { results } = await runEval({
    model: 'scripted',
    only: ['organise'],
    chatFn: async ({ messages }) => {
      step += 1;
      seen.push(messages.at(-1).content);
      return step === 1 ? call('open_url', { url: 'file:///nowhere-lg-eval' }) : say('Done.');
    },
  });
  assert.equal(results[0].pass, false);
  assert.match(seen[1], /not available in the quality check/);
});
