import test from 'node:test';
import assert from 'node:assert/strict';
import { mdCache, renderMarkdown } from '../ui/lib/markdown.js';
import { loadApp, pause, until } from './helpers/app-harness.mjs';

/** A chat with a reply under way, and the live row the page would have drawn for it. */
async function replying(body) {
  const app = await loadApp({ sessions: [{ id: 'A' }, { id: 'B' }] });
  try {
    await app.openSession('A');
    app.$('#prompt-input').value = 'question';
    const finished = app.sendPrompt();
    const run = await until(() => app.runs[0], 'the run');
    const row = app.$('#chat-live-slot').child('#live-assistant-row');
    const slots = {
      thinking: row.child('.live-thinking-slot'),
      tools: row.child('.live-tools-slot'),
      text: row.child('.live-md-slot'),
    };
    await body({ app, run, row, slots });
    run.end();
    await finished;
  } finally {
    await app.close();
  }
}

test('a reply that is still streaming is not kept in the markdown cache', async () => {
  const before = mdCache.size;
  renderMarkdown('half a reply', { cache: false });
  assert.equal(mdCache.size, before);
  renderMarkdown('a whole reply');
  assert.equal(mdCache.size, before + 1);
  assert.equal(renderMarkdown('a whole reply', { cache: false }), renderMarkdown('a whole reply'));
});

test('the last words of a burst are drawn without waiting for another event', async () => {
  await replying(async ({ run, slots }) => {
    run.send({ type: 'text_delta', text: 'Hello' });
    await until(() => slots.text.innerHTML.includes('Hello'), 'the first words');
    run.send({ type: 'text_delta', text: ' world' });
    await until(() => slots.text.innerHTML.includes('Hello world'), 'the last words');
  });
});

test('thinking is redrawn at a steady pace and stays closed and scrolled as the user left it', async () => {
  await replying(async ({ run, slots }) => {
    run.send({ type: 'thinking_delta', text: 'one' });
    await until(() => slots.thinking.innerHTML.includes('one'), 'the first thought');
    assert.match(slots.thinking.innerHTML, /<details class="thinking-box" open/);
    const box = slots.thinking.child('.thinking-box');
    box.open = false;
    slots.thinking.child('.thinking-content').scrollTop = 42;
    const writes = slots.thinking.writes;
    const startedAt = Date.now();
    for (let i = 0; i < 40; i += 1) {
      run.send({ type: 'thinking_delta', text: ` w${i}` });
      await pause(3);
    }
    await until(() => slots.thinking.innerHTML.includes('w39'), 'the last thought');
    const allowed = Math.ceil((Date.now() - startedAt) / 100) + 1;
    assert.ok(slots.thinking.writes - writes <= allowed, `${slots.thinking.writes - writes} redraws, ${allowed} allowed`);
    assert.doesNotMatch(slots.thinking.innerHTML, /<details class="thinking-box" open/);
    assert.equal(slots.thinking.child('.thinking-content').scrollTop, 42);
  });
});

test('command output fills its own card and leaves the other cards alone', async () => {
  await replying(async ({ run, slots }) => {
    run.send({ type: 'tool_call', toolCallId: 'shot', name: 'take_screenshot', arguments: {} });
    run.send({ type: 'tool_result', toolCallId: 'shot', ok: true, output: 'ok', images: ['A'.repeat(1000)] });
    run.send({ type: 'tool_call', toolCallId: 'cmd', name: 'run_command', arguments: { command: 'npm test' } });
    await until(() => slots.tools.innerHTML.includes('data-card-tool-id="cmd"'), 'the command card');
    const output = slots.tools.child('[data-card-tool-id="cmd"] .tool-body');
    const writes = slots.tools.writes;
    run.send({ type: 'tool_output', toolCallId: 'cmd', text: 'line 1\n' });
    run.send({ type: 'tool_output', toolCallId: 'cmd', text: '<b>line 2</b>\n' });
    await until(() => output.textContent.includes('line 2'), 'the output');
    assert.equal(output.textContent, 'line 1\n<b>line 2</b>\n');
    assert.equal(slots.tools.writes, writes, 'the screenshot card must not be drawn again');
    run.send({ type: 'tool_result', toolCallId: 'cmd', ok: true, output: 'all passed' });
    await until(() => slots.tools.innerHTML.includes('all passed'), 'the result');
  });
});

test('the chat clicked last is the one that opens, whichever loads first', async () => {
  const app = await loadApp({ sessions: [{ id: 'A' }, { id: 'B' }] });
  try {
    app.on(/^GET \/api\/sessions\/A$/, () => pause(40));
    const slow = app.openSession('A');
    await app.openSession('B');
    await slow;
    assert.equal(app.state.activeSession.id, 'B');

    const slowAgain = app.openSession('A');
    await app.createNewTask();
    await slowAgain;
    assert.equal(app.state.activeSession.id, 'new-1');
  } finally {
    await app.close();
  }
});

test('"Stop reading" shows only on the message being read, in its own chat', async () => {
  const messages = [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'reply' }];
  const app = await loadApp({ sessions: [{ id: 'A', messages }, { id: 'B', messages }] });
  const page = () => app.$('#chat-messages').innerHTML;
  try {
    await app.openSession('A');
    await app.clickIn('#chat-messages', '.speak-reply-btn', { idx: '1' });
    assert.match(page(), /Stop reading/);
    await app.openSession('B');
    assert.doesNotMatch(page(), /Stop reading/);
    await app.openSession('A');
    assert.match(page(), /Stop reading/, 'the reading can still be stopped where it was started');
    await app.clickIn('#chat-messages', '.speak-reply-btn', { idx: '1' });
    assert.doesNotMatch(page(), /Stop reading/);
    assert.deepEqual(app.urls(/speak/), ['POST /api/chat/speak', 'POST /api/chat/speak/stop']);
  } finally {
    await app.close();
  }
});

test('sending a message stops the reply being read aloud', async () => {
  const messages = [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'reply' }];
  const app = await loadApp({ sessions: [{ id: 'A', messages }] });
  const send = (text) => {
    app.$('#prompt-input').value = text;
    return app.sendPrompt();
  };
  try {
    await app.openSession('A');
    await app.clickIn('#chat-messages', '.speak-reply-btn', { idx: '1' });
    const first = send('next question');
    await until(() => app.runs[0], 'the run');
    assert.deepEqual(app.urls(/speak/), ['POST /api/chat/speak', 'POST /api/chat/speak/stop']);
    assert.doesNotMatch(app.$('#chat-messages').innerHTML, /Stop reading/);

    // A follow-up that has to wait its turn is still the user speaking up.
    await app.clickIn('#chat-messages', '.speak-reply-btn', { idx: '1' });
    await send('and another');
    assert.equal(app.urls(/speak\/stop/).length, 2);

    // When that follow-up starts by itself, it leaves whatever is being read alone.
    await app.clickIn('#chat-messages', '.speak-reply-btn', { idx: '1' });
    app.runs[0].end();
    await until(() => app.runs[1], 'the queued run');
    assert.equal(app.urls(/speak\/stop/).length, 2);
    app.runs[1].end();
    await first;
  } finally {
    await app.close();
  }
});

test('the dashboard leaves panels alone when nothing in them changed', async () => {
  const app = await loadApp();
  const metrics = (freeBytes) => ({
    timestamp: 1, cpu: { percent: 5 }, disks: [{ mount: '/', availableBytes: freeBytes, usedPercent: 97, usedBytes: 9e11, totalBytes: 1e12 }],
  });
  const panels = ['#dash-briefing', '#dash-network', '#dash-storage-alert'].map((id) => app.$(id));
  let free = 5e9;
  let briefing = { updatedAt: 1, news: [{ title: 'Headline', link: 'https://x.com', source: 's' }], network: { monthBytes: 5 } };
  try {
    app.on(/system\/metrics/, () => app.reply({ ok: true, metrics: metrics(free) }));
    app.on(/api\/briefing/, () => app.reply({ ok: true, briefing }));
    app.switchView('dashboard');
    await until(() => panels[0].innerHTML.includes('Headline') && panels[2].innerHTML.includes('Storage is low'), 'the dashboard');
    await app.refreshSystemMetrics();
    const writes = panels.map((el) => el.writes);
    await app.refreshSystemMetrics();
    await app.refreshSystemMetrics();
    assert.deepEqual(panels.map((el) => el.writes), writes);

    free = 500e9;
    app.on(/system\/metrics/, () => app.reply({ ok: true, metrics: { ...metrics(free), disks: [] } }));
    await app.refreshSystemMetrics();
    assert.equal(panels[2].innerHTML, '', 'the alert must clear when it no longer applies');
  } finally {
    await app.close();
  }
});

test('the "no response" note goes away when the reply picks up again', async () => {
  await replying(async ({ app, run }) => {
    app.state.streamStalled = true;
    run.send({ type: 'text_delta', text: 'back' });
    await until(() => app.state.liveAssistantMsg.content === 'back', 'the text');
    assert.equal(app.state.streamStalled, false);
  });
});
