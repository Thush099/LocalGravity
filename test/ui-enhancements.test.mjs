import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { loadApp, until } from './helpers/app-harness.mjs';

const readUi = (name) => fs.readFile(new URL(`../ui/${name}`, import.meta.url), 'utf8');

test('index.html exposes answer style, chat find bar, draft tokens, and deepseek-r1 preset with labels', async () => {
  const html = await readUi('index.html');
  for (const marker of [
    'id="answer-style-select"',
    'id="chat-find-btn"',
    'id="chat-find-bar"',
    'id="chat-find-input"',
    'id="chat-find-count"',
    'id="chat-find-prev"',
    'id="chat-find-next"',
    'id="chat-find-close"',
    'id="composer-draft-tokens"',
    'data-model="deepseek-r1:8b"',
  ]) {
    assert.ok(html.includes(marker), `ui/index.html is missing ${marker}`);
  }
  assert.match(html, /id="answer-style-select"[^>]*aria-label="Answer style"/);
  assert.match(html, /id="chat-find-btn"[^>]*aria-label="Find in conversation"/);
  assert.match(html, /id="chat-find-prev"[^>]*aria-label="Previous match"/);
  assert.match(html, /id="chat-find-next"[^>]*aria-label="Next match"/);
  assert.match(html, /id="chat-find-close"[^>]*aria-label="Close find bar"/);
  assert.match(html, /id="chat-find-input"[^>]*aria-label="Search messages in this conversation"/);
  assert.match(html, /id="thinking-toggle"[^>]*title="Cycle thinking mode: Off, Auto/);
  assert.match(html, /<option value="adaptive">Style: Adaptive<\/option>/);
  assert.match(html, /<option value="detailed">Style: Detailed<\/option>/);
  assert.match(html, /<option value="concise">Style: Concise<\/option>/);
});

test('app.js wires model capabilities, chat find, reasoned tag, and copied feedback', async () => {
  const app = await readUi('app.js');
  for (const marker of [
    'function effectiveThinkingMode(',
    'function describeModelCapabilities(',
    'function openChatFindBar(',
    'function closeChatFindBar(',
    'function updateChatFindMatches(',
    'function jumpChatFindMatch(',
    'assistant-reasoned-tag',
    'Copied ✓',
    'Deep Reasoning',
    'Fast · Vision · Tools',
    'Strong Reasoning · Vision · Tools',
    'Multimodal · Vision',
    'General · Code',
    'flashCopied(copyCodeBtn',
    'flashCopied(copyReplyBtn',
    'flashCopied(btn',
  ]) {
    assert.ok(app.includes(marker), `ui/app.js is missing ${marker}`);
  }
});

test('styles.css defines smart pill, chat find bar, editorial markdown, reasoned tag, and sidebar accent', async () => {
  const css = await readUi('styles.css');
  for (const marker of [
    '.pill-btn.smart',
    '.chat-find-bar',
    '.chat-find-input',
    '.chat-find-count',
    '.msg-row.msg-find-match',
    '.msg-row.msg-find-current',
    '.md-details',
    '.md-details-summary',
    '.md-details-body',
    '.assistant-reasoned-tag',
    '.model-cap-tag',
    '.composer-meta-row',
    '.composer-hint',
    '.composer-draft-tokens',
    '.code-meta',
    'box-shadow: inset 2.5px 0 0 var(--accent);',
  ]) {
    assert.ok(css.includes(marker), `ui/styles.css is missing ${marker}`);
  }
});

test('thinking toggle cycles off -> auto -> on -> off and run payload includes thinkingMode and answerStyle', async () => {
  const app = await loadApp({
    sessions: [{ id: 'A' }],
    config: { thinking: false, thinkingMode: 'off', answerStyle: 'adaptive' },
  });
  try {
    const thinkBtn = app.$('#thinking-toggle');
    await thinkBtn.click();
    assert.equal(app.state.config.thinkingMode, 'auto');
    assert.equal(app.state.config.thinking, false);
    assert.equal(thinkBtn.textContent, 'Deep Think: Auto');
    assert.equal(thinkBtn.classList.contains('smart'), true);
    assert.equal(thinkBtn.classList.contains('active'), false);

    await thinkBtn.click();
    assert.equal(app.state.config.thinkingMode, 'on');
    assert.equal(app.state.config.thinking, true);
    assert.equal(thinkBtn.textContent, 'Deep Think: On');
    assert.equal(thinkBtn.classList.contains('active'), true);
    assert.equal(thinkBtn.classList.contains('smart'), false);

    await app.openSession('A');
    app.$('#answer-style-select').value = 'concise';
    app.$('#prompt-input').value = 'Explain SQLite WAL mode';
    const finished = app.sendPrompt();
    const run = await until(() => app.runs[0], 'the run');
    assert.equal(run.body.thinkingMode, 'on');
    assert.equal(run.body.answerStyle, 'concise');
    run.end();
    await finished;

    await thinkBtn.click();
    assert.equal(app.state.config.thinkingMode, 'off');
    assert.equal(app.state.config.thinking, false);
    assert.equal(thinkBtn.textContent, 'Deep Think: Off');
    assert.equal(thinkBtn.classList.contains('active'), false);
    assert.equal(thinkBtn.classList.contains('smart'), false);
  } finally {
    await app.close();
  }
});
