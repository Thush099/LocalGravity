import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { compactConversation } from '../backend/agent/compactor.mjs';
import { buildModelMessages, runAgentTurn } from '../backend/agent/loop.mjs';
import { streamOllamaChat } from '../backend/providers/ollama.mjs';
import { getRuntimePaths } from '../backend/state/paths.mjs';

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-recovery-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

/** A model that makes these calls one step at a time, then says it is done. */
function scripted(calls) {
  let step = 0;
  return async () => {
    const call = calls[step];
    step += 1;
    return call ? { content: '', toolCalls: [{ id: `call-${step}`, ...call }] } : { content: 'Done.', toolCalls: [] };
  };
}

async function runCalls(t, calls, files = {}) {
  const home = await tempHome(t);
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(home, name), content);
  const session = { id: 'calls', messages: [] };
  await runAgentTurn({
    session,
    userMessage: 'Fix value.txt and check it',
    paths: getRuntimePaths(home),
    cwd: home,
    persistSession: false,
    providerConfig: { provider: 'ollama', safetyMode: 'auto' },
    chatFn: scripted(calls),
  });
  return session.messages.filter((m) => m.role === 'tool');
}

const CHECK = { name: 'run_command', arguments: { command: 'grep fixed value.txt' } };
const WRITE = { name: 'write_file', arguments: { path: 'value.txt', content: 'fixed\n' } };

test('the same check may run again after a change', async (t) => {
  const results = await runCalls(t, [CHECK, WRITE, CHECK], { 'value.txt': 'broken\n' });
  assert.deepEqual(results.map((r) => r.ok), [false, true, true], results.at(-1).content);
});

test('repeating a call with no change in between is still blocked', async (t) => {
  const read = { name: 'read_file', arguments: { path: 'value.txt' } };
  const failedWrite = { name: 'edit_file', arguments: { path: 'missing.txt', target: 'a', replacement: 'b' } };
  const results = await runCalls(t, [read, failedWrite, read], { 'value.txt': 'broken\n' });
  assert.match(results.at(-1).content, /Loop Breaker/);
});

test('two changes that keep undoing the need for each other do not loop for ever', async (t) => {
  const touch = { name: 'run_command', arguments: { command: 'touch other.txt' } };
  const results = await runCalls(t, [WRITE, touch, WRITE, touch, WRITE, touch]);
  assert.ok(results.filter((r) => /Loop Breaker/.test(r.content)).length >= 2);
});

test('a request that starts after Stop is refused at once', async () => {
  const controller = new AbortController();
  controller.abort();
  const outcome = await Promise.race([
    streamOllamaChat({ baseUrl: 'http://127.0.0.1:9', model: 'm', messages: [], signal: controller.signal }).catch((err) => err.name),
    new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1000).unref()),
  ]);
  assert.equal(outcome, 'AbortError');
});

test('Stop while older messages are being summarised ends the turn and keeps the history', async (t) => {
  const controller = new AbortController();
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200);
    res.write(`${JSON.stringify({ message: { content: 'Summ' } })}\n`);
    setTimeout(() => controller.abort(), 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const messages = Array.from({ length: 8 }, (_, i) => [
    { role: 'user', content: `question ${i} ${'x'.repeat(1500)}` },
    { role: 'assistant', content: `answer ${i} ${'y'.repeat(1500)}` },
  ]).flat();
  const session = { id: 'stop', messages: [...messages] };
  const events = [];
  const result = await Promise.race([
    runAgentTurn({
      session,
      userMessage: 'Explain how tides form',
      paths: getRuntimePaths(await tempHome(t)),
      persistSession: false,
      providerConfig: { provider: 'ollama', model: 'm', ollamaUrl: `http://127.0.0.1:${server.address().port}` },
      abortSignal: controller.signal,
      onEvent: (event) => events.push(event),
    }),
    new Promise((resolve) => setTimeout(() => resolve({ status: 'still waiting' }), 3000).unref()),
  ]);
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(events.filter((e) => e.type === 'done').map((e) => e.status), ['cancelled']);
  assert.equal(session.messages[0].content, messages[0].content);
  assert.equal(session.messages.length, messages.length + 1);
});

test('an existing summary is not summarised again on every step', async () => {
  const messages = [
    { role: 'user', content: '[Compacted earlier conversation context]\nTrip to Penang, budget 3000.', isCompactionSummary: true },
    { role: 'user', content: 'Compare these files' },
    ...[1, 2, 3].flatMap((i) => [
      { role: 'assistant', content: '', toolCalls: [{ id: `r${i}`, name: 'read_file', arguments: { path: `f${i}` } }] },
      { role: 'tool', toolCallId: `r${i}`, toolName: 'read_file', content: 'z'.repeat(9000) },
    ]),
  ];
  let summaries = 0;
  const result = await compactConversation(messages, {
    numCtx: 8192,
    summarizeFn: async () => {
      summaries += 1;
      return 'shorter';
    },
  });
  assert.equal(summaries, 0);
  assert.equal(result.compacted, false);
  assert.equal(result.messages, messages);
});

test('thinking that is never sent back does not trigger a summary', async () => {
  const messages = Array.from({ length: 5 }, (_, i) => [
    { role: 'user', content: `question ${i}` },
    { role: 'assistant', content: `answer ${i}`, thinking: 'z'.repeat(6000) },
  ]).flat();
  const result = await compactConversation(messages, { numCtx: 8192, summarizeFn: async () => 'summary' });
  assert.equal(result.compacted, false);
});

test('tool calls that never got a result are answered when the history is sent again', () => {
  const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'run_command', arguments: { command: id } }));
  const session = [
    { role: 'user', content: 'make three files' },
    { role: 'assistant', content: '', toolCalls: calls },
    { role: 'tool', toolCallId: 'b', toolName: 'run_command', ok: true, content: 'made b' },
    { role: 'user', content: 'never mind' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'd', name: 'read_file', arguments: {} }] },
  ];
  const before = JSON.stringify(session);
  for (const provider of ['ollama', 'openai', 'anthropic']) {
    const sent = buildModelMessages('sys', session, provider).slice(2);
    assert.deepEqual(
      sent.map((m) => [m.role, m.toolCallId, m.content]),
      [
        ['assistant', undefined, ''],
        ['tool', 'b', 'made b'],
        ['tool', 'a', 'Cancelled by the user.'],
        ['tool', 'c', 'Cancelled by the user.'],
        ['user', undefined, 'never mind'],
        ['assistant', undefined, ''],
        ['tool', 'd', 'Cancelled by the user.'],
      ],
      provider
    );
  }
  assert.equal(JSON.stringify(session), before, 'the saved conversation is not modified');
});

test('an empty reply is not sent back to the model', () => {
  const sent = buildModelMessages('sys', [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: '', thinking: 'hmm' },
    { role: 'user', content: 'again' },
  ]);
  assert.deepEqual(sent.map((m) => m.role), ['system', 'user', 'user']);
});

/** Run a turn whose model streams `events`, after which the user presses Stop. */
async function stopAfter(t, events, { before = [] } = {}) {
  const home = await tempHome(t);
  const controller = new AbortController();
  const session = { id: 'partial', messages: [] };
  const earlier = scripted(before);
  let step = 0;
  const result = await runAgentTurn({
    session,
    userMessage: 'Explain how tides form',
    paths: getRuntimePaths(home),
    cwd: home,
    providerConfig: { provider: 'ollama', safetyMode: 'auto' },
    abortSignal: controller.signal,
    chatFn: async (request) => {
      step += 1;
      if (step <= before.length) return earlier(request);
      for (const event of events) request.onEvent(event);
      controller.abort();
      throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
    },
  });
  assert.equal(result.status, 'cancelled');
  const saved = JSON.parse(await fs.readFile(path.join(getRuntimePaths(home).sessionsDir, 'partial.json'), 'utf8'));
  return saved.messages.at(-1);
}

const text = (value) => ({ type: 'text_delta', text: value });

test('Stop keeps the part of the reply that was already on screen', async (t) => {
  const last = await stopAfter(t, [text('Tides form because '), text('the Moon pulls')]);
  assert.equal(last.role, 'assistant');
  assert.equal(last.content, 'Tides form because the Moon pulls');
  assert.equal(last.stoppedEarly, true);
});

test('Stop adds no reply when nothing had been written', async (t) => {
  assert.equal((await stopAfter(t, [{ type: 'thinking_delta', text: 'let me see' }])).role, 'user');
  assert.equal((await stopAfter(t, [text(' \n')])).role, 'user');
  assert.equal((await stopAfter(t, [text('Let me look that up'), { type: 'response_reset' }])).role, 'user');
});

test('Stop does not repeat text from an earlier step or save half a tool call', async (t) => {
  const before = [{ name: 'list_dir', arguments: { path: '.' } }];
  assert.equal((await stopAfter(t, [], { before })).role, 'tool');
  const last = await stopAfter(t, [text('<think>plan</think>Reading it now.\n<tool_call>{"name": "read_f')], { before });
  assert.equal(last.content, 'Reading it now.');
});

test('a reply cut short by an error keeps what was written', async (t) => {
  const session = { id: 'error', messages: [] };
  const result = await runAgentTurn({
    session,
    userMessage: 'Explain how tides form',
    paths: getRuntimePaths(await tempHome(t)),
    persistSession: false,
    providerConfig: { provider: 'anthropic' },
    chatFn: async ({ onEvent }) => {
      onEvent(text('Tides form because'));
      throw new Error('Overloaded');
    },
  });
  assert.equal(result.status, 'error');
  assert.deepEqual(session.messages.slice(1).map((m) => m.content), ['Tides form because', '> Error: Overloaded']);
});
