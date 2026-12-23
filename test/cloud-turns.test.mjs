import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { streamAnthropicChat } from '../backend/providers/anthropic.mjs';
import { streamOpenAIChat } from '../backend/providers/openai-compat.mjs';
import { delegateTaskTool, verifyTaskTool } from '../backend/tools/agent-tool.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

async function tempHome(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lg-cloud-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

/** Answer each request with the next list of stream events, and record what was asked. */
function stubFetch(t, replies) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const reply = replies[Math.min(requests.length, replies.length - 1)];
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    if (reply instanceof Response) return reply;
    return new Response(reply.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

const says = (text) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
];
const calls = (name, input) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `t-${name}`, name } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
];
const claude = { provider: 'anthropic', apiKey: 'k', model: 'claude-sonnet-5-6', safetyMode: 'auto' };

test('an error in the middle of a stream is an error, not a finished answer', async (t) => {
  const messages = [{ role: 'user', content: 'hi' }];
  stubFetch(t, [
    [...says('Tides form'), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }],
    [{ choices: [{ delta: { content: 'Tides form' } }] }, { error: { code: 502, message: 'Upstream failed' } }],
  ]);
  await assert.rejects(streamAnthropicChat({ apiKey: 'k', model: 'm', messages }), /Overloaded/);
  await assert.rejects(streamOpenAIChat({ baseUrl: 'http://mock.test/v1', model: 'm', messages }), /Upstream failed/);
});

test('a sub-agent uses the same provider as the chat that started it', async (t) => {
  const requests = stubFetch(t, [calls('delegate_task', { task: 'Count the files' }), says('There are 3 files.'), says('Done: 3 files.')]);
  const session = { id: 'parent', messages: [] };
  await runAgentTurn({
    session,
    userMessage: 'Delegate counting the files to a sub-agent',
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: claude,
    requestApproval: async () => ({ approved: true }),
  });
  assert.deepEqual(requests.map((r) => new URL(r.url).host), Array(3).fill('api.anthropic.com'));
  assert.equal(session.messages.at(-1).content, 'Done: 3 files.');
});

test('a sub-agent of an unattended run stays under the same limits', async (t) => {
  const home = await tempHome(t);
  const context = { paths: getRuntimePaths(home), cwd: home, providerConfig: claude, isHeadless: true, allowAutoRun: false };
  for (const run of [
    () => delegateTaskTool({ task: 'Write a file' }, context),
    () => verifyTaskTool({ task: 'Is it there?', answer: 'Yes', verifiers: 2 }, context),
  ]) {
    stubFetch(t, [calls('write_file', { path: 'made.txt', content: 'x' }), calls('write_file', { path: 'made.txt', content: 'x' }), says('Finished. VERDICT: UNCERTAIN')]);
    await run();
    await assert.rejects(fs.access(path.join(home, 'made.txt')), 'audit mode must not write files');
  }
});

test('a sub-agent that fails is reported as failed', async (t) => {
  const home = await tempHome(t);
  stubFetch(t, [new Response('bad key', { status: 401 })]);
  const result = await delegateTaskTool({ task: 'Count the files' }, { paths: getRuntimePaths(home), cwd: home, providerConfig: claude });
  assert.equal(result.ok, false);
  assert.match(result.error, /401/);
});

test('without a chosen folder, relative paths mean the home folder', async (t) => {
  const home = await tempHome(t);
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = originalHome;
  });
  let step = 0;
  for (const cwd of [undefined, '']) {
    const name = `note-${step}.txt`;
    step += 1;
    let replied = false;
    await runAgentTurn({
      session: { id: 'home', messages: [] },
      userMessage: 'Write a note file',
      paths: getRuntimePaths(path.join(home, '.lg')),
      cwd,
      persistSession: false,
      providerConfig: { provider: 'ollama', safetyMode: 'auto' },
      chatFn: async () => {
        if (replied) return { content: 'Done.', toolCalls: [] };
        replied = true;
        return { content: '', toolCalls: [{ id: 'w', name: 'write_file', arguments: { path: name, content: 'hi' } }] };
      },
    });
    assert.equal(await fs.readFile(path.join(home, name), 'utf8'), 'hi');
  }
});

/** Eight short chat turns; how many extra calls were spent on summaries, and what was kept. */
async function shortChat(t, provider) {
  const session = { id: 'chat', messages: [] };
  const windows = new Set();
  let summaries = 0;
  for (let turn = 0; turn < 8; turn++) {
    await runAgentTurn({
      session,
      userMessage: `Tell me more about point ${turn}`,
      paths: getRuntimePaths(await tempHome(t)),
      persistSession: false,
      providerConfig: { provider, numCtx: 8192 },
      onEvent: (event) => event.type === 'context_stats' && windows.add(event.numCtx),
      chatFn: async ({ messages }) => {
        if (/^Summarize this conversation/.test(messages[0].content)) summaries += 1;
        return { content: `Point ${turn} in a few words.`, toolCalls: [] };
      },
    });
  }
  return { summaries, kept: session.messages.length, windows: [...windows] };
}

test('a short cloud chat is never summarised to fit the local window', async (t) => {
  for (const provider of ['anthropic', 'openai', 'gemini', 'groq', 'openrouter']) {
    const chat = await shortChat(t, provider);
    assert.deepEqual([provider, chat.summaries, chat.kept], [provider, 0, 16]);
    assert.ok(chat.windows[0] >= 100000, `${provider} reports its own window`);
  }
});

test('local and custom servers keep the window set in Settings', async (t) => {
  for (const provider of ['ollama', 'custom']) {
    assert.deepEqual((await shortChat(t, provider)).windows, [8192], provider);
  }
});
