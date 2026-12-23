import test from 'node:test';
import assert from 'node:assert/strict';
import { loadApp, pause, until } from './helpers/app-harness.mjs';

const loadedModel = { ollama: { running: true, models: [], runningModels: [{ name: 'test-model' }] } };

/** Start the app, run the test, and always stop the app's timers. */
function appTest(name, options, body) {
  test(name, async () => {
    const app = await loadApp(options);
    try {
      await body(app);
    } finally {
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
