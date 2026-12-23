import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

/**
 * Run one turn that asks for `touch started`, answering each approval in turn. Home, the
 * app's data folder and the files with made-up keys are all in one temporary folder.
 */
async function runWithAnswers(t, answers) {
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-edited-')));
  const paths = getRuntimePaths(path.join(cwd, 'data'));
  const previous = { HOME: process.env.HOME, LOCALGRAVITY_HOME: process.env.LOCALGRAVITY_HOME };
  Object.assign(process.env, { HOME: cwd, LOCALGRAVITY_HOME: paths.root });
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(cwd, { recursive: true, force: true });
  });
  await fs.mkdir(paths.root);
  await fs.writeFile(paths.configFile, '{"note":"made up"}');
  await fs.writeFile(path.join(cwd, '.env'), 'KEY=made-up');
  const asked = [];
  const events = [];
  let step = 0;
  await runAgentTurn({
    session: { id: 'edited', title: 'Test', messages: [] },
    userMessage: 'Run the command',
    paths,
    cwd,
    providerConfig: { provider: 'ollama', model: 'qwen3.5:9b', safetyMode: 'ask', numCtx: 16384 },
    chatFn: async () =>
      step++ === 0
        ? { thinking: '', content: '', toolCalls: [{ id: 'tc1', name: 'run_command', arguments: { command: 'touch started' } }] }
        : { thinking: '', content: 'Done.', toolCalls: [] },
    onEvent: (event) => events.push(event),
    requestApproval: async (request) => {
      asked.push({ ...request, command: request.arguments.command });
      return answers[asked.length - 1] ?? { approved: false };
    },
  });
  return {
    asked,
    prompts: events.filter((event) => event.type === 'approval_required').length,
    result: events.find((event) => event.type === 'tool_result' && event.toolCallId === 'tc1'),
    files: await fs.readdir(cwd),
  };
}

test('an edited command that opens a private file asks once more', async (t) => {
  const denied = await runWithAnswers(t, [{ approved: true, editedCommand: 'cat .env' }, { approved: false }]);
  assert.deepEqual(denied.asked.map(({ command }) => command), ['touch started', 'cat .env']);
  assert.equal(denied.prompts, 2);
  assert.match(denied.asked[1].reason, /keys or passwords/);
  assert.equal(denied.result.ok, false);
  assert.doesNotMatch(denied.result.output, /made-up/);

  // The page sends the command back with every approval, so the same text is not an edit.
  const approved = await runWithAnswers(t, [
    { approved: true, editedCommand: 'cat .env' },
    { approved: true, editedCommand: 'cat .env' },
  ]);
  assert.equal(approved.asked.length, 2);
  assert.match(approved.result.output, /made-up/);
});

test('an edited command is refused when it is never allowed, and otherwise just runs', async (t) => {
  const blocked = await runWithAnswers(t, [{ approved: true, editedCommand: 'cat data/config.json' }]);
  assert.equal(blocked.asked.length, 1);
  assert.match(blocked.result.output, /Blocked/);

  const ordinary = await runWithAnswers(t, [{ approved: true, editedCommand: 'touch edited' }]);
  assert.equal(ordinary.asked.length, 1);
  assert.ok(ordinary.files.includes('edited') && !ordinary.files.includes('started'));

  const unchanged = await runWithAnswers(t, [{ approved: true, editedCommand: 'touch started' }]);
  assert.equal(unchanged.asked.length, 1);
  assert.ok(unchanged.files.includes('started'));
});
