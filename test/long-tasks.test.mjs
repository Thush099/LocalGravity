import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { estimateMessagesTokens, fitMessagesToBudget } from '../backend/agent/compactor.mjs';
import { runAgentTurn } from '../backend/agent/loop.mjs';
import { streamAnthropicChat } from '../backend/providers/anthropic.mjs';
import { streamOllamaChat } from '../backend/providers/ollama.mjs';
import { streamOpenAIChat } from '../backend/providers/openai-compat.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

const REQUEST = 'Read these six files and list the bugs';

function readTurn(count, size) {
  const messages = [{ role: 'system', content: 'rules' }, { role: 'user', content: REQUEST }];
  for (let i = 0; i < count; i += 1) {
    messages.push({ role: 'assistant', content: '', toolCalls: [{ id: `t${i}`, name: 'read_file', arguments: { path: `f${i}` } }] });
    messages.push({ role: 'tool', toolCallId: `t${i}`, toolName: 'read_file', ok: true, content: `FILE${i} ${'x'.repeat(size)} END${i}` });
  }
  return messages;
}

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-long-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

test('a long run of file reads is made to fit, keeping the request and the newest output', () => {
  const messages = readTurn(6, 11000);
  const before = JSON.stringify(messages);
  const fitted = fitMessagesToBudget(messages, 5000);

  assert.ok(estimateMessagesTokens(fitted.messages) <= 5000);
  assert.equal(fitted.messages.length, messages.length, 'every call keeps its result');
  assert.equal(fitted.messages[1].content, REQUEST);
  const sizes = fitted.messages.filter((m) => m.role === 'tool').map((m) => m.content.length);
  assert.ok(sizes.at(-1) > sizes[0] * 5, `newest should keep the most: ${sizes.join(', ')}`);
  assert.match(fitted.messages.at(-1).content, /FILE5[\s\S]*END5$/, 'the newest output keeps its start and end');
  assert.match(fitted.messages[3].content, /shortened/i);
  assert.ok(fitted.trimmedTools > 0);
  assert.equal(fitted.trimmedUser, false);
  assert.equal(JSON.stringify(messages), before, 'the saved conversation is not modified');
});

test('a full window is not re-read from the start on every step', () => {
  const budget = 5600;
  const messages = [{ role: 'system', content: 's'.repeat(3500) }, { role: 'user', content: REQUEST }];
  let previous = [];
  let fullSteps = 0;
  let rereads = 0;
  for (let step = 0; step < 20; step += 1) {
    const { messages: sent } = fitMessagesToBudget(messages, budget);
    assert.ok(estimateMessagesTokens(sent) <= budget, `step ${step} is too long`);
    if (sent !== messages) {
      fullSteps += 1;
      // Ollama reuses its work only up to the first message that changed.
      if (previous.some((m, i) => m.content !== sent[i].content)) rereads += 1;
    }
    previous = sent;
    messages.push(...readTurn(1, 2300).slice(2));
  }
  assert.ok(fullSteps >= 10, `${fullSteps} full steps`);
  assert.ok(rereads <= fullSteps * 0.6, `${rereads} of ${fullSteps} steps changed an earlier message`);
});

test('results from one batch share the space instead of the last one taking it all', () => {
  const calls = [0, 1, 2, 3].map((i) => ({ id: `t${i}`, name: 'read_file', arguments: { path: `f${i}` } }));
  const messages = [
    { role: 'user', content: REQUEST },
    { role: 'assistant', content: '', toolCalls: calls },
    ...calls.map((c) => ({ role: 'tool', toolCallId: c.id, toolName: 'read_file', content: c.id.repeat(4000) })),
  ];
  const { messages: fitted } = fitMessagesToBudget(messages, 3000);
  assert.ok(estimateMessagesTokens(fitted) <= 3000);
  const sizes = fitted.filter((m) => m.role === 'tool').map((m) => m.content.length);
  assert.ok(Math.min(...sizes) > 1000, sizes.join(', '));
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 200, sizes.join(', '));
});

test('a conversation that already fits is left alone', () => {
  const messages = readTurn(1, 200);
  assert.deepEqual(fitMessagesToBudget(messages, 5000), { messages, trimmedTools: 0, trimmedUser: false });
});

test('one message longer than the window keeps its start and end', () => {
  const messages = [{ role: 'user', content: `Fix this log: START ${'y'.repeat(60000)} FINISH` }];
  const fitted = fitMessagesToBudget(messages, 4000);
  assert.ok(estimateMessagesTokens(fitted.messages) <= 4000);
  assert.match(fitted.messages[0].content, /^Fix this log: START[\s\S]*FINISH$/);
  assert.equal(fitted.trimmedUser, true);
});

test('a local turn never sends more than the window, and a cloud turn is not cut to local size', async (t) => {
  const home = await tempHome(t);
  await fs.writeFile(path.join(home, 'big.txt'), 'line of text to read\n'.repeat(900));
  const run = async (provider) => {
    const sent = [];
    let call = 0;
    const session = { id: 's', messages: [] };
    await runAgentTurn({
      session,
      userMessage: 'Read big.txt closely, several parts, then report',
      paths: getRuntimePaths(path.join(home, provider)),
      cwd: home,
      persistSession: false,
      providerConfig: { provider, numCtx: 4096, safetyMode: 'auto' },
      chatFn: async ({ messages, tools }) => {
        sent.push(estimateMessagesTokens(messages) + Math.ceil(JSON.stringify(tools).length / 3.5));
        call += 1;
        if (call > 5) return { content: 'done', toolCalls: [] };
        return { content: '', toolCalls: [{ id: `c${call}`, name: 'read_file', arguments: { path: 'big.txt', start_line: call, end_line: 800 } }] };
      },
    });
    return { peak: Math.max(...sent), session };
  };
  const local = await run('ollama');
  assert.ok(local.peak <= 4096, `local peak was ${local.peak}`);
  assert.ok(local.session.messages.some((m) => m.role === 'tool' && m.content.length > 9000), 'saved history keeps the full output');
  assert.ok((await run('openai')).peak > 4096);
});

test('the user is told when their own message had to be cut', async (t) => {
  const events = [];
  await runAgentTurn({
    session: { id: 's', messages: [] },
    userMessage: `Explain this text: ${'z '.repeat(30000)}`,
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: { provider: 'ollama', numCtx: 4096 },
    chatFn: async () => ({ content: 'ok', toolCalls: [] }),
    onEvent: (e) => events.push(e),
  });
  const warnings = events.filter((e) => e.type === 'warning');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /longer than this model can read/i);
});

test('reaching the step limit ends with a summary of what was done', async (t) => {
  let n = 0;
  const session = { id: 's', messages: [] };
  const result = await runAgentTurn({
    session,
    userMessage: 'calculate the running sums one by one',
    maxSteps: 3,
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: { provider: 'ollama' },
    chatFn: async ({ tools }) => {
      n += 1;
      if (!tools?.length) return { content: 'I finished two sums; one is left.', toolCalls: [] };
      return { content: '', toolCalls: [{ id: `c${n}`, name: 'calculate', arguments: { expression: `1+${n}` } }] };
    },
  });
  assert.equal(result.status, 'completed');
  const last = session.messages.at(-1);
  assert.match(last.content, /I finished two sums; one is left\./);
  assert.match(last.content, /step limit \(3\)/i);
  assert.equal(last.stoppedEarly, true, 'the chat can offer to continue');
  assert.ok(!session.messages.some((m) => m.role === 'user' && /step limit/i.test(m.content)), 'the internal request is not saved');
});

test('the step limit still ends cleanly when the summary fails', async (t) => {
  let n = 0;
  const session = { id: 's', messages: [] };
  const result = await runAgentTurn({
    session,
    userMessage: 'calculate the running sums one by one',
    maxSteps: 2,
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: { provider: 'ollama' },
    chatFn: async ({ tools }) => {
      n += 1;
      if (!tools?.length) throw new Error('model went away');
      return { content: '', toolCalls: [{ id: `c${n}`, name: 'calculate', arguments: { expression: `2+${n}` } }] };
    },
  });
  assert.equal(result.status, 'completed');
  assert.match(session.messages.at(-1).content, /step limit \(2\)/i);
});

function stubFetch(t, body, contentType) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200, headers: { 'Content-Type': contentType } });
  t.after(() => {
    globalThis.fetch = original;
  });
}

const ndjson = (...rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const messages = [{ role: 'user', content: 'hi' }];

test('Ollama reports a reply that ran out of room', async (t) => {
  stubFetch(t, ndjson({ message: { content: 'Once upon' } }, { done: true, done_reason: 'length' }), 'application/x-ndjson');
  assert.equal((await streamOllamaChat({ model: 'm', messages })).truncated, true);
});

test('Ollama does not flag a reply that finished', async (t) => {
  stubFetch(t, ndjson({ message: { content: 'Done.' } }, { done: true, done_reason: 'stop' }), 'application/x-ndjson');
  assert.ok(!(await streamOllamaChat({ model: 'm', messages })).truncated);
});

test('a tool call cut off part-way is refused instead of writing half a file', async (t) => {
  const half = '<tool_call><function=write_file><parameter=path>a.md</parameter><parameter=content>first half of the';
  stubFetch(t, ndjson({ message: { content: half } }, { done: true, done_reason: 'length' }), 'application/x-ndjson');
  const { toolCalls } = await streamOllamaChat({ model: 'm', messages });
  assert.equal(toolCalls.length, 1);
  assert.match(toolCalls[0].parseError, /cut off/i);
});

test('cloud providers report a reply that ran out of room', async (t) => {
  const sse = (...rows) => rows.map((r) => `data: ${JSON.stringify(r)}\n\n`).join('');
  stubFetch(t, sse({ choices: [{ delta: { content: 'Once' } }] }, { choices: [{ delta: {}, finish_reason: 'length' }] }) + 'data: [DONE]\n\n', 'text/event-stream');
  assert.equal((await streamOpenAIChat({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'm', messages })).truncated, true);
  stubFetch(t, sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Once' } }, { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } }), 'text/event-stream');
  assert.equal((await streamAnthropicChat({ baseUrl: 'http://127.0.0.1:1', apiKey: 'test', model: 'm', messages })).truncated, true);
});

test('a cut-off reply is saved as cut off', async (t) => {
  const session = { id: 's', messages: [] };
  await runAgentTurn({
    session,
    userMessage: 'write a long story',
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: { provider: 'ollama' },
    chatFn: async () => ({ content: 'Once upon', toolCalls: [], truncated: true }),
  });
  assert.equal(session.messages.at(-1).truncated, true);
});
