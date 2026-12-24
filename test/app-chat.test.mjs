import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, pause, until } from './helpers/app-harness.mjs';

const loadedModel = { ollama: { running: true, models: [], runningModels: [{ name: 'test-model' }] } };

/** Start the app, run the test, and always stop the app's timers. */
function appTest(name, options, body) {
  test(name, async () => {
    const app = await loadApp(options);
    let giveUp;
    try {
      await Promise.race([
        body(app),
        new Promise((_, reject) => { giveUp = setTimeout(() => reject(new Error('the test never finished')), 20_000); }),
      ]);
    } finally {
      clearTimeout(giveUp);
      await app.close();
    }
  });
}

/** Type a message in the composer and wait for its run to reach the server. */
async function startRun(app, text) {
  const count = app.runs.length;
  app.$('#prompt-input').value = text;
  const finished = app.sendPrompt();
  const run = await until(() => app.runs[count], `the run for "${text}"`);
  return { run, finished };
}

appTest('Stop leaves the local model loaded', { sessions: [{ id: 'A' }], health: loadedModel }, async (app) => {
  await app.openSession('A');
  const { finished } = await startRun(app, 'question');
  await app.$('#stop-btn').click();
  await finished;
  await pause(20);
  assert.deepEqual(app.urls(/unload/), []);
});

appTest('a lost connection still unloads a model that may be stuck', { sessions: [{ id: 'A' }], health: loadedModel }, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  run.drop();
  await finished;
  await until(() => app.urls(/unload/).length === 1, 'the unload request');
});

appTest('pressing Enter twice in a new chat sends once', {}, async (app) => {
  app.on(/^POST \/api\/sessions$/, () => pause(30));
  app.$('#prompt-input').value = 'hello';
  const first = app.sendPrompt();
  await pause(5);
  const second = app.sendPrompt();
  await until(() => app.runs.length > 0, 'the run');
  await pause(50);
  assert.deepEqual(app.urls(/^POST/), ['POST /api/sessions', 'POST /api/sessions/new-1/run']);
  assert.equal(app.$('#prompt-input').value, '');
  app.runs[0].end();
  await Promise.all([first, second]);
});

appTest('a chat that could not be created keeps the text and can be sent again', {}, async (app) => {
  let fail = true;
  app.on(/^POST \/api\/sessions$/, () => (fail ? app.reply({ ok: false, error: 'disk full' }, 500) : undefined));
  app.$('#prompt-input').value = 'hello';
  await assert.rejects(app.sendPrompt(), /disk full/);
  assert.equal(app.$('#prompt-input').value, 'hello');
  fail = false;
  const { run, finished } = await startRun(app, 'hello');
  run.end();
  await finished;
});

appTest('a failed action tells the user, and a cancelled one stays quiet', {}, async (app) => {
  await app.page.fire('unhandledrejection', { reason: new Error('disk full') });
  assert.match(app.toasts().at(-1) || '', /disk full/);
  await app.page.fire('unhandledrejection', { reason: Object.assign(new Error('aborted'), { name: 'AbortError' }) });
  await app.page.fire('unhandledrejection', { reason: undefined });
  assert.equal(app.toasts().length, 2);
  assert.ok(app.toasts().at(-1).length > 10, 'a failure without a reason still needs words');
});

appTest('Teach as skill and running an automation leave the draft alone', {
  sessions: [{ id: 'A', messages: [{ role: 'user', content: 'u' }, { role: 'assistant', content: 'a' }] }],
}, async (app) => {
  await app.openSession('A');
  const draft = 'my half-written draft';
  app.$('#prompt-input').value = draft;
  app.state.attachments = [{ path: '/tmp/x.pdf', name: 'x.pdf' }];

  const teach = app.clickIn('#chat-messages', '.teach-skill-btn', { idx: '1' });
  const first = await until(() => app.runs[0], 'the teach run');
  assert.match(first.body.message, /SKILL\.md/);
  assert.deepEqual(first.body.attachments, []);
  first.end();
  await teach;
  await until(() => !app.state.isRunning, 'the run to end');

  app.state.automations = [{ id: 'auto', prompt: 'tidy up' }];
  const automation = app.clickIn('#automations-grid', '.run-auto-btn', { id: 'auto' });
  const second = await until(() => app.runs[1], 'the automation run');
  assert.equal(second.body.message, 'tidy up');
  assert.deepEqual(second.body.attachments, []);
  second.end();
  await automation;

  assert.equal(app.$('#prompt-input').value, draft);
  assert.equal(app.state.attachments.length, 1);
});

const twoChats = {
  sessions: [
    { id: 'A', mode: 'engineer', cwd: '/work/a' },
    { id: 'B', mode: 'researcher', cwd: '/work/b' },
  ],
};

/** Queue a follow-up behind the current run, the way typing it in the composer does. */
async function queue(app, text) {
  app.$('#prompt-input').value = text;
  await app.sendPrompt();
}

appTest('a queued follow-up runs in its own chat while another chat stays open', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  await queue(app, 'follow-up for A');
  await app.openSession('B');
  app.$('#prompt-input').value = 'draft for B';
  run.end();
  await finished;

  const next = await until(() => app.runs[1], 'the queued run');
  assert.equal(next.sessionId, 'A');
  assert.equal(next.body.message, 'follow-up for A');
  assert.equal(next.body.mode, 'engineer', "the run must use the mode chosen in A, not the one showing in B");
  assert.equal(next.body.cwd, '/work/a');
  assert.equal(app.state.activeSession.id, 'B', 'the chat being read must not be swapped away');
  assert.equal(app.state.activeSession.messages.length, 0);
  assert.equal(app.$('#prompt-input').value, 'draft for B');
  next.end();
  await until(() => !app.state.isRunning, 'the queued run to end');
});

appTest('a queued follow-up whose chat cannot be opened is kept, never sent elsewhere', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  await queue(app, 'only for A');
  await app.openSession('B');
  app.saved.delete('A');
  run.end();
  await finished;
  await until(() => app.toasts().some((text) => /queued message/i.test(text)), 'an explanation');
  assert.equal(app.runs.length, 1);
  assert.equal(app.state.queuedMessages[0].text, 'only for A');
  assert.match(app.$('#queued-text').textContent, /only for A/);
});

appTest('a queued instant action stays an instant action', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  await app.sendPrompt({ text: 'System health', attachments: [], instantAction: 'system_health' });
  run.end();
  await finished;
  const next = await until(() => app.runs[1], 'the queued run');
  assert.equal(next.body.instantAction, 'system_health');
});

appTest('Stop holds the queue until the user sends it', twoChats, async (app) => {
  await app.openSession('A');
  const { finished } = await startRun(app, 'first');
  await queue(app, 'second');
  await app.$('#stop-btn').click();
  await finished;
  await pause(30);
  assert.equal(app.runs.length, 1, 'Stop must not start the queued message');
  assert.equal(app.$('#queued-bar').classList.contains('hidden'), false);
  assert.match(app.$('#queued-text').textContent, /Not sent.*second/);

  const other = await startRun(app, 'something else');
  other.run.end();
  await other.finished;
  await pause(30);
  assert.equal(app.runs.length, 2, 'a held message must not follow a later run by itself');

  app.$('#queued-now-btn').click();
  const held = await until(() => app.runs[2], 'the held message to be sent');
  assert.equal(held.body.message, 'second');
  assert.equal(app.$('#queued-bar').classList.contains('hidden'), true);
});

appTest('Send now stops the reply and sends the queue in order', twoChats, async (app) => {
  await app.openSession('A');
  const { finished } = await startRun(app, 'first');
  await queue(app, 'second');
  await queue(app, 'third');
  await app.$('#queued-now-btn').click();
  await finished;
  const second = await until(() => app.runs[1], 'the message sent now');
  assert.equal(second.body.message, 'second');
  second.end();
  const third = await until(() => app.runs[2], 'the message after it');
  assert.equal(third.body.message, 'third');
});

appTest('a message typed with no chat open gets a new chat even while another runs', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  app.state.activeSession = null;
  await queue(app, 'unrelated');
  run.end();
  await finished;
  const next = await until(() => app.runs[1], 'the queued run');
  assert.equal(next.sessionId, 'new-1');
});

appTest('a reply waiting for approval in another chat says so', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  const call = { type: 'tool_call', toolCallId: 't1', name: 'run_command', arguments: {} };
  run.send(call);
  run.send({ type: 'approval_required', toolCallId: 't1', reason: 'r', preview: 'p' });
  await until(() => app.state.liveAssistantMsg.tools[0]?.status === 'wait', 'the approval');
  assert.deepEqual(app.toasts(), [], 'the open chat already shows the approval');
  await app.openSession('B');
  run.send({ ...call, toolCallId: 't2' });
  run.send({ type: 'approval_required', toolCallId: 't2', reason: 'r', preview: 'p' });
  await until(() => app.toasts().some((text) => /"A" is waiting for your approval/.test(text)), 'the notice');
  run.end();
  await finished;
});

appTest('Stop keeps the partial reply when the saved chat lacks it', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  app.saved.get('A').messages = [{ role: 'user', content: 'question' }];
  run.send({ type: 'text_delta', text: 'Half of the answer' });
  await until(() => app.state.liveAssistantMsg.content, 'the first words');
  await app.$('#stop-btn').click();
  await finished;
  const last = app.state.activeSession.messages.at(-1);
  assert.deepEqual([last.role, last.content, last.stoppedEarly], ['assistant', 'Half of the answer', true]);
  assert.match(app.$('#chat-messages').innerHTML, /Half of the answer/);
  assert.match(app.$('#chat-messages').innerHTML, /stopped before it was finished/);
  assert.match(app.$('#chat-messages').innerHTML, /retry-turn-btn/, 'a stopped reply can be regenerated');
});

appTest('Stop reloads the chat only after the server has saved it', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  run.send({ type: 'text_delta', text: 'Half' });
  await until(() => app.state.liveAssistantMsg.content, 'the first words');
  app.on(/cancel$/, async () => {
    await pause(40);
    app.saved.get('A').messages = [
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'Half', stoppedEarly: true },
    ];
  });
  app.calls.length = 0;
  app.$('#stop-btn').click();
  await pause(10);
  assert.equal(app.state.isRunning, true, 'the run is not over until the server says so');
  assert.match(app.$('#chat-messages').innerHTML, /question/);
  await finished;
  assert.deepEqual(app.urls(/sessions\/A/), ['POST /api/sessions/A/cancel', 'GET /api/sessions/A']);
  assert.equal(app.state.activeSession.messages.length, 2, 'the saved reply must not be shown twice');
});

appTest('a finished reply stays on screen when the chat cannot be reloaded', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  run.send({ type: 'text_delta', text: 'Full answer' });
  await until(() => app.state.liveAssistantMsg.content, 'the answer');
  app.on(/^GET \/api\/sessions\/A$/, () => app.reply({ ok: false, error: 'busy' }, 500));
  run.end();
  await finished;
  assert.match(app.$('#chat-messages').innerHTML, /Full answer/);
  assert.ok(!app.state.activeSession.messages.at(-1).stoppedEarly);
});

appTest('a reply cut off by a lost connection keeps what had arrived', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  app.saved.get('A').messages = [{ role: 'user', content: 'question' }];
  run.send({ type: 'text_delta', text: 'Half of the answer' });
  await until(() => app.state.liveAssistantMsg.content, 'the first words');
  run.drop();
  await finished;
  assert.equal(app.state.activeSession.messages.at(-1).content, 'Half of the answer');
  assert.equal(app.state.activeSession.messages.at(-1).stoppedEarly, true);
});

const threeTurns = [1, 2, 3].flatMap((n) => [{ role: 'user', content: `q${n}` }, { role: 'assistant', content: `r${n}` }]);

appTest('Regenerate and Edit wait until the running reply is over', {
  sessions: [{ id: 'A', messages: threeTurns }],
}, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'q4');
  await app.clickIn('#chat-messages', '.retry-turn-btn', { idx: '5' });
  assert.match(app.toasts().at(-1), /Stop/);
  await app.clickIn('#chat-messages', '.user-edit-btn', { idx: '4' });
  assert.equal(app.state.editingMessageIndex, null);
  assert.deepEqual(app.urls(/truncate/), []);
  assert.equal(app.state.queuedMessages.length, 0);
  run.end();
  await finished;
});

appTest('deleting the running chat drops what was queued for it', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'first');
  await queue(app, 'second');
  app.on(/^DELETE/, () => { run.end(); });
  await answer(app, app.clickIn('#sessions-list', '.session-del-btn', { del: 'A' }), /A/, '#m-confirm');
  await finished;
  await pause(30);
  assert.equal(app.runs.length, 1);
  assert.equal(app.$('#queued-bar').classList.contains('hidden'), true);
});

appTest('reopening a chat that is replying shows its steps once', twoChats, async (app) => {
  await app.openSession('A');
  const { run, finished } = await startRun(app, 'question');
  run.send({ type: 'tool_call', toolCallId: 't1', name: 'list_dir', arguments: { path: '/x' } });
  await until(() => app.state.liveAssistantMsg.tools.length, 'the tool');
  app.saved.get('A').messages = [
    { role: 'user', content: 'question' },
    { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'list_dir', arguments: { path: '/x' } }] },
    { role: 'tool', toolCallId: 't1', content: 'a.txt', ok: true },
  ];
  await app.openSession('B');
  await app.openSession('A');
  assert.equal(app.$('#chat-messages').innerHTML.match(/class="msg-assistant/g).length, 1);
  assert.deepEqual(app.state.displayedItems.map((item) => item.type), ['user', 'assistant']);
  run.end();
  await finished;
});

/** Press a button that asks first, check the question, and answer it. */
async function answer(app, pressed, question, button) {
  await until(() => !app.$('#modal-backdrop').classList.contains('hidden'), 'the question');
  assert.match(`${app.$('#modal-title').textContent} ${app.$('#modal-body').innerHTML}`, question);
  await app.$(button).click();
  await pressed;
  assert.equal(app.$('#modal-backdrop').classList.contains('hidden'), true);
}

appTest('deleting a chat, skill or knowledge doc asks first and names it', {
  sessions: [{ id: 'A', title: 'Tax <2026>' }],
}, async (app) => {
  await app.openSession('A');
  app.state.knowledge = [{ name: 'prefs', title: 'My preferences' }];
  for (const [container, button, dataset, question, url] of [
    ['#sessions-list', '.session-del-btn', { del: 'A' }, /Tax &lt;2026&gt;/, 'DELETE /api/sessions/A'],
    ['#skills-grid', '.del-skill-btn', { slug: 'reel-export' }, /reel-export/, 'DELETE /api/skills/reel-export'],
    ['#knowledge-grid', '.del-know-btn', { name: 'prefs' }, /My preferences/, 'DELETE /api/knowledge/prefs'],
  ]) {
    await answer(app, app.clickIn(container, button, dataset), question, '#m-cancel');
    await answer(app, app.clickIn(container, button, dataset), question, '#modal-close-btn');
    assert.deepEqual(app.urls(/^DELETE/), [], `${button} must wait for a yes`);
    await answer(app, app.clickIn(container, button, dataset), question, '#m-confirm');
    assert.deepEqual(app.urls(/^DELETE/), [url]);
    app.calls.length = 0;
  }
});

appTest('removing an Ollama model asks first and names it', {
  health: { ollama: { running: true, models: [{ name: 'qwen3.5:9b', size: 6e9 }], runningModels: [] } },
}, async (app) => {
  const remove = app.$('.del-ollama-btn');
  remove.dataset.model = 'qwen3.5:9b';
  app.$('#ollama-models-list').querySelectorAll = (sel) => (sel === '.del-ollama-btn' ? [remove] : []);
  app.switchView('settings');
  await until(() => remove.handlers.click, 'the settings page');
  await answer(app, remove.click(), /qwen3\.5:9b/, '#m-cancel');
  assert.deepEqual(app.urls(/^DELETE/), []);
  await answer(app, remove.click(), /qwen3\.5:9b/, '#m-confirm');
  assert.deepEqual(app.urls(/^DELETE/), ['DELETE /api/models/ollama/qwen3.5%3A9b']);
});

appTest('Regenerate and Edit ask only when later turns would be lost', {
  sessions: [{ id: 'A', messages: threeTurns }],
}, async (app) => {
  await app.openSession('A');
  const retry = (idx) => app.clickIn('#chat-messages', '.retry-turn-btn', { idx: String(idx) });
  await answer(app, retry(1), /2 later turns/, '#m-cancel');
  assert.deepEqual(app.urls(/truncate|run/), []);

  app.$('#user-inline-edit-input').value = 'q2 but better';
  const save = () => app.clickIn('#chat-messages', '.user-edit-save-btn', { idx: '2' });
  app.state.editingMessageIndex = 2;
  await answer(app, save(), /1 later turn[^s]/, '#m-cancel');
  assert.equal(app.state.editingMessageIndex, 2, 'saying no must keep the edit open');
  assert.equal(app.saved.get('A').messages.length, 6);

  const last = retry(5);
  const run = await until(() => app.runs[0], 'the last reply to regenerate without a question');
  assert.equal(run.body.message, 'q3');
  run.end();
  await last;

  app.saved.get('A').messages = threeTurns;
  await app.openSession('A');
  const pressed = retry(1);
  await until(() => !app.$('#modal-backdrop').classList.contains('hidden'), 'the question');
  app.$('#m-confirm').click();
  const again = await until(() => app.runs[1], 'the confirmed run');
  assert.equal(again.body.message, 'q1');
  assert.equal(app.saved.get('A').messages.length, 0);
  again.end();
  await pressed;
});

appTest('a file link in a reply is shown in Finder, and web links are left alone', twoChats, async (app) => {
  const sent = [];
  let prevented = 0;
  const press = (href) => {
    const link = { href };
    return app.$('#chat-messages').fire('click', {
      target: { closest: (sel) => (sel === '.md-link' ? link : null) },
      preventDefault: () => { prevented += 1; },
    });
  };
  await press('http://localhost:3000/');
  assert.equal(prevented, 0, 'a plain browser opens the link itself');
  globalThis.webkit = { messageHandlers: { localgravity: { postMessage: (message) => sent.push(message) } } };
  try {
    await press('http://localhost:3000/');
    await press('file:///tmp/report.md');
    await press('https://example.com/');
  } finally {
    delete globalThis.webkit;
  }
  assert.deepEqual(sent, [
    { type: 'revealInFinder', path: '/tmp/report.md' },
  ]);
  assert.equal(prevented, 1);
});

appTest('New task opens an untouched task again instead of adding another', { sessions: [{ id: 'A', messages: [{ role: 'user', content: 'hi' }] }] }, async (app) => {
  const press = async () => {
    const count = app.urls(/^GET \/api\/sessions$/).length;
    app.$('#new-task-btn').click();
    await until(() => app.urls(/^GET \/api\/sessions$/).length >= count + 2, 'the chat list');
    await pause(20);
  };
  await press();
  assert.equal(app.state.activeSession.id, 'new-1');
  await app.openSession('A');
  await press();
  assert.equal(app.state.activeSession.id, 'new-1');
  assert.equal(app.urls(/^POST \/api\/sessions$/).length, 1);

  // A task whose first message is still being answered is not untouched.
  const { run, finished } = await startRun(app, 'question');
  await press();
  assert.equal(app.state.activeSession.id, 'new-2');
  run.end();
  await finished;
});

appTest('"Ollama stopped" goes away by itself once Ollama answers', {
  health: { ollama: { running: false, models: [], runningModels: [] }, system: { tools: { ollama: true } } },
}, async (app) => {
  assert.equal(app.$('#ollama-status-text').textContent, 'Ollama stopped');
  app.on(/GET \/api\/system\/metrics/, () => app.reply({ ok: true, metrics: {}, history: [], ollama: { running: true, models: [], runningModels: [{ name: 'test-model' }] } }));
  await app.refreshSystemMetrics();
  assert.equal(app.$('#ollama-status-text').textContent, 'Ollama ready · test-model loaded');
});

appTest('an old briefing is shown at once and then brought up to date', {}, async (app) => {
  const briefing = (title) => ({ updatedAt: new Date().toISOString(), news: [{ title, source: 'BBC' }] });
  app.on(/GET \/api\/briefing$/, () => app.reply({ ok: true, briefing: briefing('Yesterday'), stale: true }));
  app.on(/GET \/api\/briefing\?refresh=1/, () => app.reply({ ok: true, briefing: briefing('This morning'), stale: false }));
  await app.refreshBriefing();
  await until(() => app.$('#dash-briefing').innerHTML.includes('This morning'), 'the new briefing');
  assert.equal(app.urls(/refresh=1/).length, 1);
});
