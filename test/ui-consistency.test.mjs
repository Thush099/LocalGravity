import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { TOOL_DEFINITIONS } from '../backend/tools/registry.mjs';
import { INSTANT_ACTION_IDS } from '../backend/actions.mjs';
import { HUMAN_TOOL_META, permissionHintHtml } from '../ui/lib/tool-cards.js';

/**
 * Guards against UI ↔ backend drift: the welcome-screen chips must match the
 * server's instant-action whitelist, and every registered tool must have a
 * human-readable label so the chat UI never shows a raw snake_case tool name.
 */
function extractBlock(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `ui/app.js is missing ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(end, -1, `ui/app.js block starting at ${startMarker} never closes with ${endMarker}`);
  return source.slice(start, end);
}

async function readAppSource() {
  return fs.readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
}

test('UI instant-action chips match the backend whitelist exactly', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'const INSTANT_ACTIONS = [', '];');
  const uiIds = [...block.matchAll(/id: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(uiIds.length > 0, 'no instant-action ids parsed from ui/app.js');
  assert.deepEqual(uiIds.sort(), [...INSTANT_ACTION_IDS].sort());
});

test('every registry tool has a human-readable UI label', () => {
  const labeled = new Set(Object.keys(HUMAN_TOOL_META).filter((name) => HUMAN_TOOL_META[name].label));
  assert.ok(labeled.size >= TOOL_DEFINITIONS.length, 'fewer labels than registered tools');
  const missing = TOOL_DEFINITIONS.map((t) => t.function.name).filter((name) => !labeled.has(name));
  assert.deepEqual(missing, [], `tools missing HUMAN_TOOL_META labels: ${missing.join(', ')}`);
});

test('agent warning events are shown to the user', async () => {
  const app = await readAppSource();
  assert.match(
    app,
    /evt\.type === 'warning'\)\s*\{\s*showToast\(evt\.message \|\| 'A setting could not be saved\.'\);/,
  );
});

test('friendlyError turns raw model failures into actionable messages', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'const ERROR_HINTS = [', 'async function sendPrompt');
  const friendlyError = new Function(`${block}\nreturn friendlyError;`)();
  const cases = [
    ['connect ECONNREFUSED 127.0.0.1:11434', /Ollama|responding/i],
    ['401 Unauthorized: invalid api key', /API key|rejected/i],
    ['429 Too Many Requests', /rate-limiting/i],
    ['model_not_found: qwen99', /not available|model/i],
    ['Request timed out after 120s', /timed out/i],
    ['maximum context length exceeded', /too long|compacts/i],
    // Ollama's 500 for malformed model tool-call XML also contains "Ollama";
    // it must not be reported as "the local model isn't responding".
    ['Ollama chat error (500): {"error":"XML syntax error on line 3: element <function> closed by </parameter>"}', /malformed|retried|tool call/i],
    ['something odd happened', /Something went wrong/i],
  ];
  for (const [msg, hint] of cases) {
    const r = friendlyError(msg);
    assert.match(`${r.title} ${r.hint}`, hint, `friendlyError(${JSON.stringify(msg)}) should be actionable`);
    assert.equal(r.detail, msg, 'keeps the raw detail for debugging');
  }
  assert.equal(friendlyError(undefined).detail, 'Model error');
  assert.doesNotMatch(
    friendlyError('Ollama chat error (500): XML syntax error on line 3').title,
    /isn't responding/i,
    'a malformed tool-call error is not an Ollama outage'
  );
});

test('formatCompactionSavings reports passes and token savings, hiding no-op compactions', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function formatCompactionSavings(', 'function updateContextSavings');
  const formatCompactionSavings = new Function(`${block}\nreturn formatCompactionSavings;`)();
  // A real compaction reports how many passes ran and how many tokens it freed.
  assert.equal(formatCompactionSavings(2, 5000, 1900), 'compacted 2×, saved 3.1k tokens');
  assert.equal(formatCompactionSavings(1, 800, 500), 'compacted 1×, saved 300 tokens');
  // A compaction that frees nothing must never brag about savings.
  assert.equal(formatCompactionSavings(1, 1000, 1000), '');
  assert.equal(formatCompactionSavings(1, 500, 800), '');
  // Missing/invalid passes fall back to a single pass rather than a NaN or zero-times label.
  assert.equal(formatCompactionSavings(undefined, 5000, 4000), 'compacted 1×, saved 1.0k tokens');
  // The savings surface is wired into the context meter markup.
  const index = await readIndexSource();
  assert.match(index, /id="context-savings"/, 'index.html exposes the compaction-savings element');
});

test('compactionDetail exposes the raw breakdown behind the savings summary', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function compactionDetail(', 'function updateContextSavings');
  const compactionDetail = new Function(`${block}\nreturn compactionDetail;`)();
  // A real compaction shows passes and the token count before → after.
  assert.equal(compactionDetail(2, 5000, 1900), 'Compacted 2× · 5000 → 1900 tokens');
  assert.equal(compactionDetail(1, 800, 500), 'Compacted 1× · 800 → 500 tokens');
  // No savings → no tooltip, matching the empty summary.
  assert.equal(compactionDetail(1, 1000, 1000), '');
  assert.equal(compactionDetail(1, 500, 800), '');
  // Missing/invalid passes fall back to a single pass.
  assert.equal(compactionDetail(undefined, 5000, 4000), 'Compacted 1× · 5000 → 4000 tokens');
});

test('formatBytes reads every unit so small byte counts are not shown as 0 MB', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function formatBytes(', 'function formatRelativeTime');
  const formatBytes = new Function(`${block}\nreturn formatBytes;`)();
  // Large sizes keep their familiar MB/GB rendering.
  assert.equal(formatBytes(2684354560), '2.5 GB');
  assert.equal(formatBytes(5242880), '5 MB');
  // Small byte counts (e.g. a fresh restart's network counters) must not round to "0 MB".
  assert.equal(formatBytes(1536), '2 KB');
  assert.equal(formatBytes(500), '500 B');
  // Zero, negative, and invalid input render as "0 B" instead of "-0 MB" or "NaN".
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(NaN), '0 B');
});

test('formatRelativeTime reads a sub-minute timestamp as "now", never "0m"', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function formatRelativeTime(', 'function applyTheme');
  const formatRelativeTime = new Function(`${block}\nreturn formatRelativeTime;`)();
  // Missing/invalid input renders as blank.
  assert.equal(formatRelativeTime(null), '');
  assert.equal(formatRelativeTime('not-a-date'), '');
  // Anything under a minute — including the old 45–59s "0m" window — reads as "now".
  assert.equal(formatRelativeTime(Date.now() - 50000), 'now');
  assert.equal(formatRelativeTime(Date.now() - 10000), 'now');
  // Larger gaps fall through to the familiar compact units.
  assert.equal(formatRelativeTime(Date.now() - 120000), '2m');
  assert.equal(formatRelativeTime(Date.now() - 3 * 3600 * 1000), '3h');
});

test('estimateTokens tolerates malformed message lists instead of throwing', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function estimateTokens(', 'function updateContextMeter');
  const estimateTokens = new Function(`${block}\nreturn estimateTokens;`)();
  // A null / non-array / empty list estimates zero rather than crashing.
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens('nope'), 0);
  assert.equal(estimateTokens([]), 0);
  // A normal message counts its content; malformed entries are skipped safely.
  assert.equal(estimateTokens([{ content: 'abcd' }]), 8 + Math.ceil(4 / 3.5));
  assert.equal(estimateTokens([null, 'junk', { content: 'ab' }]), 8 + Math.ceil(2 / 3.5));
});

async function readIndexSource() {
  return fs.readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
}

async function readCssSource() {
  return fs.readFile(new URL('../ui/styles.css', import.meta.url), 'utf8');
}

test('dashboard bottom half uses the responsive card grid', async () => {
  const index = await readIndexSource();
  const css = await readCssSource();
  assert.ok(index.includes('class="dash-grid"'), 'dashboard should use the .dash-grid responsive grid');
  assert.ok(!index.includes('dash-columns'), 'the legacy .dash-columns split should be gone');
  assert.ok(css.includes('.dash-grid'), '.dash-grid must be styled');
  assert.ok(css.includes('repeat(auto-fit'), 'the grid must reflow responsively across monitors');
  assert.ok(css.includes('.dash-runtime-card'), 'the runtime summary bar keeps its full-width treatment');
});

/** Buttons in a markup source whose visible content is only a symbol or an icon. */
function symbolButtons(source) {
  return [...source.matchAll(/<button\b((?:[^>$]|\$\{[^}]*\}|\$)*)>([\s\S]*?)<\/button>/g)].filter(([, , body]) => {
    const text = body.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '');
    const literals = [...text.matchAll(/\$\{([^}]*)\}/g)].flatMap(([, code]) => {
      const strings = [...code.matchAll(/'([^']*)'/g)].map((m) => m[1]);
      return strings.length ? strings : ['a computed label'];
    });
    return !/[a-z]/i.test(text.replace(/\$\{[^}]*\}/g, '').replace(/&\w+;/g, '') + literals.join(''));
  });
}

test('every icon-only button has a spoken name', async () => {
  // A symbol such as "×" or "☆" is read out in place of the title, so the title is not enough.
  const sources = [await readIndexSource(), await readAppSource()];
  const buttons = sources.flatMap(symbolButtons);
  assert.ok(buttons.length > 10, 'the markup scan should find the icon buttons');
  const unnamed = buttons.filter(([, attributes]) => !/aria-label(ledby)?=/.test(attributes)).map(([html]) => html);
  assert.deepEqual(unnamed, []);
});

test('every form label belongs to a field, so clicking it works and it is read out', async () => {
  const source = (await readIndexSource()) + (await readAppSource());
  const loose = [...source.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)].filter(([, attributes, body]) => {
    if (/<(input|select|textarea)\b/.test(body)) return false;
    const id = attributes.match(/\bfor="([^"]+)"/)?.[1];
    return !id || !source.includes(`id="${id}"`);
  });
  assert.deepEqual(loose.map(([html]) => html), []);
});

test('a dialog starts in its first field, not on the close button', async () => {
  const app = await readAppSource();
  const start = app.indexOf('function openModal(');
  const body = app.slice(start, app.indexOf('\n}', start));
  assert.match(body, /\(\$\('#modal-body'\)\.querySelector\(FIRST_FIELD\) \|\| \$\('#modal-close-btn'\)\)\?\.focus\(\)/);
});

test('a task in the sidebar opens from a real button, separate from its pin, rename and delete', async () => {
  const app = await readAppSource();
  const start = app.indexOf('function renderSessionItemHtml(');
  const row = app.slice(start, app.indexOf('function renderSessionsList(', start));
  assert.match(row, /<button type="button" class="session-title-wrap"/);
  assert.ok(row.indexOf('</button>') < row.indexOf('session-pin-btn'), 'buttons must not be nested');
});

test('the briefing card carries the agenda, and late suggestions load below it', async () => {
  const index = await readIndexSource();
  const at = (marker) => {
    assert.equal(index.split(marker).length, 2, `${marker} should appear exactly once`);
    return index.indexOf(marker);
  };
  const briefing = at('dash-briefing-card');
  const network = at('dash-network-card');
  for (const id of ['id="dash-agenda"', 'id="dash-open-timetable"']) {
    assert.ok(at(id) > briefing && at(id) < network, `${id} belongs in the briefing card`);
  }
  // Suggestions arrive about two seconds after the page. Above the hero they pushed it down.
  assert.ok(at('id="dash-smart-assist"') > network, 'suggestions must not load above the hero cards');
});

test('the network card does not call two different amounts "this month"', async () => {
  const app = await readAppSource();
  const start = app.indexOf('function renderNetwork(');
  const card = app.slice(start, app.indexOf('\n}', start));
  // The ring only counts what macOS can trace to an app; the figures count all traffic.
  assert.match(card, /centerLabel: usingMonth \? 'traced to apps' : 'open now'/);
  assert.match(card, /macOS only shows apps with an open connection, so this is part of the total\./);
  assert.match(card, /All Wi-Fi and Ethernet traffic/);
  assert.match(card, /Last speed test/);
});

test('values that change every few seconds are not read out each time', async () => {
  const index = await readIndexSource();
  for (const id of ['dash-stats', 'monitor-updated']) {
    assert.doesNotMatch(index.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))[0], /aria-live/, id);
  }
});

test('dashboard resource tiles render live waves and an actionable storage alert', async () => {
  const index = await readIndexSource();
  const app = await readAppSource();
  for (const id of ['dash-cpu-spark', 'dash-mem-spark', 'dash-gpu-spark', 'dash-disk-spark']) {
    assert.ok(index.includes(`id="${id}"`), `missing live-wave container ${id}`);
  }
  assert.ok(!index.includes('dash-cpu-bar'), 'static usage bars should be replaced by live waves');
  assert.ok(index.includes('id="dash-storage-alert"'), 'the low-storage alert container must exist');
  assert.ok(app.includes('data-clean-downloads'), 'the storage alert must link to the Clean downloads capability');
  assert.ok(app.includes('getCleanDownloadsPrompt'), 'the Clean downloads capability must launch from the alert');
  assert.ok(app.includes('renderSparkline'), 'the tiles draw real-time waves from renderSparkline');
});
test('emptyState escapes copy and keeps the action hook intact', async () => {
  const app = await readAppSource();
  const block = extractBlock(app, 'function emptyState(', '\nconst ZAP_ICON');
  const escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const emptyState = new Function('escapeHtml', `${block}\nreturn emptyState;`)(escapeHtml);

  const html = emptyState({
    icon: '<svg></svg>',
    title: '<b>No</b> skills',
    detail: 'a & b',
    action: { label: 'Go', attrs: 'data-empty-action="x"' },
  });
  assert.match(html, /role="status"/);
  assert.match(html, /&lt;b&gt;No&lt;\/b&gt; skills/);
  assert.match(html, /a &amp; b/);
  assert.match(html, /data-empty-action="x"/);
  assert.ok(!html.includes('<b>'), 'user copy must never be interpolated raw');

  const plain = emptyState({ title: 'Nothing' });
  assert.ok(!plain.includes('empty-state-action'), 'no action button without an action');
});

test('dialogs hide the page behind them from keyboard and assistive tech', async () => {
  const app = await readAppSource();
  assert.match(app, /function setShellInert\(on\)/, 'shell inert helper must exist');
  assert.match(app, /setShellInert\(true\)/, 'opening a dialog must inert the shell');
  assert.match(app, /function trapTabKey/, 'Tab must stay inside an open dialog');
  const html = await fs.readFile(new URL('../ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="modal-backdrop"[^>]*aria-labelledby="modal-title"/, 'dialog needs an accessible name');
});


test('a silent assistant turn renders an explanation instead of an empty bubble', async () => {
  const app = await readAppSource();
  assert.match(app, /empty-reply-note/, 'the blank-reply fallback class is missing');
  assert.match(app, /No written reply came back/, 'the blank-reply explanation is missing');
  assert.match(app, /const showActions = !item\.isStreaming \|\| item\.isError;/, 'retry actions must appear for silent turns');
  const css = await fs.readFile(new URL('../ui/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.empty-reply-note \{/, 'the blank-reply style is missing');
});

test('permission denials offer a one-click route to Privacy settings', async () => {
  const app = await readAppSource();
  const hint = permissionHintHtml({ status: 'fail', output: 'Operation not permitted' });
  assert.match(hint, /permission-note/, 'the permission hint markup is missing');
  assert.match(hint, /data-privacy-pane/, 'the permission button target is missing');
  assert.match(app, /closest\('\[data-privacy-pane\]'\)/, 'the permission button is not wired');
  assert.match(app, /api\/system\/privacy-pane/, 'the privacy pane endpoint is not wired');
  const css = await fs.readFile(new URL('../ui/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.permission-note \{/, 'the permission hint style is missing');
});

test('Smart Assist refreshes after dashboard signals load and ignores stale responses', async () => {
  const app = await readAppSource();
  assert.match(app, /suggestionRequestId/, 'suggestion responses need a monotonic freshness guard');
  const metrics = extractBlock(app, 'async function refreshSystemMetrics()', '\nfunction updateMonitorAutoRefresh(');
  assert.match(metrics, /if \(!hadMetrics\) refreshSuggestions\(\)/, 'first live metrics should refresh dashboard suggestions');
  const briefing = extractBlock(app, 'async function refreshBriefing(', '\nfunction renderBriefing(');
  assert.match(briefing, /refreshSuggestions\(\)/, 'a refreshed briefing should refresh derived suggestions');
});

test('the dashboard preloads the configured local model instead of waiting for a prompt', async () => {
  const app = await readAppSource();
  assert.match(
    app,
    /requestOllamaWarmup\(state\.config\.model\)/,
    'init must warm the configured model so the first prompt does not pay the load'
  );
  assert.match(app, /provider === 'ollama'/, 'only Ollama models are preloaded');
});

test('a rejected automation save keeps the dialog open and explains why', async () => {
  const app = await readAppSource();
  const handler = extractBlock(app, "$('#m-save-auto').onclick = async () => {", '\n  };');
  assert.match(handler, /try \{/, 'the save request must be able to fail visibly');
  assert.match(handler, /catch \(err\)/, 'a rejected save needs a catch block');
  assert.match(handler, /showToast\(err\.message \|\| 'Could not save automation'\)/, 'the failure must reach the user');
  const catchAt = handler.indexOf('catch (err)');
  assert.ok(catchAt !== -1 && handler.indexOf('closeModal()') > catchAt,
    'the dialog must only close after the save succeeds');
});

test('a failed automation re-read never discards the cards already on screen', async () => {
  const app = await readAppSource();
  const refresh = extractBlock(app, 'async function refreshAutomations(', '\n}');
  assert.match(refresh, /async function refreshAutomations\(\{ what \}\)/, 'the refresh helper needs to know what was written');
  assert.doesNotMatch(refresh, /state\.automations\s*=/, 'a failed re-read must keep the last known automations');
  assert.match(refresh, /catch \(err\)/, 'a failed re-read has to be caught');
  assert.match(refresh, /showToast\(/, 'a stale automation grid must be explained to the user');
  for (const call of [
    "if (await refreshAutomations({ what: 'a save' }))",
    "if (await refreshAutomations({ what: 'a delete' }))",
    "if (await refreshAutomations({ what: 'the schedule update' }))",
  ]) {
    assert.ok(app.includes(call), `post-write reload is missing: ${call}`);
  }
});

test('an unreadable automation list never poses as an empty one', async () => {
  const app = await readAppSource();
  const load = extractBlock(app, 'async function loadAutomations() {', '\n}');
  assert.match(load, /try \{/, 'the automation read must handle its own failure');
  assert.match(load, /automationsLoadError = null/, 'a successful read clears the error');
  assert.match(load, /automationsLoadError = err\.message/, 'a failed read must be remembered');
  assert.match(load, /renderAutomationsGrid\(\)/, 'both outcomes have to re-render');
  const grid = extractBlock(app, 'function renderAutomationsGrid() {', '\n  grid.innerHTML = state.automations');
  assert.match(grid, /if \(state\.automationsLoadError\)/, 'the error state must render before the empty state');
  assert.ok(
    grid.indexOf('state.automationsLoadError') < grid.indexOf('state.automations.length === 0'),
    'the empty state must not win over a load error'
  );
  assert.match(app, /data-empty-action="reload-automations"/, 'the error state needs a retry button');
  assert.match(app, /'\[data-empty-action="reload-automations"\]'\)\) loadAutomations\(\)/,
    'the retry button must re-run the loader');
});

test('an unreadable skills or knowledge list never poses as an empty one', async () => {
  const app = await readAppSource();
  for (const [loader, field, gridStart, retry] of [
    ['async function loadSkills() {', 'skillsLoadError', 'function renderSkillsGrid() {', 'reload-skills'],
    ['async function loadKnowledge() {', 'knowledgeLoadError', 'function renderKnowledgeGrid() {', 'reload-knowledge'],
  ]) {
    const load = extractBlock(app, loader, '\n}');
    assert.match(load, /try \{/, `${loader} must handle its own failure`);
    assert.match(load, new RegExp(`${field} = null`), 'a successful read clears the error');
    assert.match(load, new RegExp(`${field} = err\\.message`), 'a failed read must be remembered');
    const from = app.indexOf(gridStart);
    assert.notEqual(from, -1, `${gridStart} is missing from ui/app.js`);
    // Slice up to the point where the grid starts filtering, so the assertion below only
    // compares positions inside the renderer instead of finding the loader's assignment.
    const render = app.slice(from, app.indexOf('const filtered', from));
    assert.ok(
      render.includes(`if (state.${field})`),
      `${gridStart} must check the load error before it filters or renders an empty state`
    );
    assert.ok(app.includes(`data-empty-action="${retry}"`), 'the error state needs a retry button');
    assert.ok(app.includes(`'[data-empty-action="${retry}"]'))`), 'the retry button must re-run the loader');
  }
});

test('an automation card explains a failed run instead of only saying error', async () => {
  const app = await readAppSource();
  // The card text is built by lib/automation-card.js (unit-tested there); the view must
  // escape every piece it interpolates and show the recorded reason on its own line.
  assert.match(app, /\$\{escapeHtml\(a\.lastRun\)\}/, 'the last-run line must be escaped before it reaches innerHTML');
  assert.match(
    app,
    /a\.failure \? `[^`]*\$\{escapeHtml\(a\.failure\)\}/,
    'the recorded failure reason has to be shown and escaped'
  );
});

test('a model pull says so when the download stalls, and keeps its progress', async () => {
  const app = await readAppSource();
  const pull = extractBlock(app, 'const doPull = async (modelName) => {', '\n  };');
  assert.match(pull, /idleMs: PULL_STREAM_IDLE_MS/, 'the pull stream needs its own idle budget');
  assert.match(pull, /onIdle: \(seconds\) =>/, 'a stalled pull has to be reported');
  assert.match(pull, /Stalled/, 'the progress line must say it stalled rather than freezing');
  assert.match(pull, /lastPercent/, 'the last known percentage should be kept in the stall message');
  const idle = app.match(/const PULL_STREAM_IDLE_MS = ([^;]+);/);
  assert.ok(idle, 'PULL_STREAM_IDLE_MS must be defined');
  assert.ok(Number(eval(idle[1].replace(/_/g, ''))) >= 300000, 'a pull may go quiet for minutes, not seconds');
});

test('a failed model pull never announces an install', async () => {
  const app = await readAppSource();
  const pull = extractBlock(app, 'const doPull = async (modelName) => {', '\n  };');
  // The endpoint reports a failure as an event and still ends the stream cleanly, so the
  // stream resolving must not be read as success — that produced "Error: …" followed by
  // "Installed …" for a typo'd model name.
  assert.match(pull, /let pullError = null/, 'the failure has to be remembered past the stream');
  assert.match(pull, /if \(pullError\) throw new Error\(pullError\)/, 'a reported failure must fail the pull');
  const throwAt = pull.indexOf('if (pullError) throw new Error(pullError)');
  const successAt = pull.indexOf('showToast(`Installed ${tag}`)');
  assert.ok(throwAt !== -1 && successAt !== -1 && throwAt < successAt, 'the failure must be checked before the success toast');
  assert.match(pull, /evt\.type === 'error'/, 'the outer error event carries its message on a different field');
});

test('the message box keeps Send inside when a preview narrows it', async () => {
  const css = await readCssSource();
  assert.match(css, /\.composer-dock \{[^}]*container-type: inline-size/);
  assert.match(css, /@container \(max-width: 600px\) \{\s*\.composer-local \{\s*display: none/);
  assert.match(css, /\.composer-local \{[^}]*text-overflow: ellipsis/);
});
