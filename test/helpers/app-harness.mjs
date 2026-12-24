/**
 * Runs the real ui/app.js in Node, so a test can press its buttons and see what it asks the
 * server for. The page is a stand-in: every selector yields one lasting fake element that
 * remembers its handlers and HTML. There is no layout and no HTML parsing, so this covers
 * behaviour only; how things look still needs a browser.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const uiDir = new URL('../../ui/', import.meta.url);
const EXPORTS = [
  'state', 'sendPrompt', 'openSession', 'createNewTask', 'renderMessages', 'scheduleLiveUpdate',
  'refreshSystemMetrics', 'switchView', 'refreshHealth', 'refreshBriefing',
];
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;

export const pause = (ms = 0) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Wait for something to become true instead of guessing how long it takes. */
export async function until(check, what = 'the expected state') {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await pause(2);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function fakeElement(selector) {
  const classes = new Set(/^#(modal|palette)-backdrop$/.test(selector) ? ['hidden'] : []);
  const children = new Map();
  const attributes = new Map();
  let html = '';
  const el = {
    selector, handlers: {}, dataset: {}, style: {}, options: [], value: '', textContent: '', checked: true,
    disabled: false, hidden: false, inert: false, open: false, isConnected: true, writes: 0, bytes: 0, appended: [],
    scrollHeight: 100, scrollTop: 0, clientHeight: 100, offsetParent: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : Boolean(force);
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    },
    get innerHTML() { return html; },
    set innerHTML(value) { html = String(value); el.writes += 1; el.bytes += html.length; },
    addEventListener: (type, fn) => { (el.handlers[type] ||= []).push(fn); },
    removeEventListener() {},
    setAttribute: (name, value) => attributes.set(name, String(value)),
    getAttribute: (name) => attributes.get(name) ?? null,
    removeAttribute: (name) => attributes.delete(name),
    querySelector: (sel) => children.get(sel) ?? null,
    querySelectorAll: () => [],
    closest: () => null,
    contains: () => false,
    appendChild: (child) => { el.appended.push(child); return child; },
    focus() {}, blur() {}, select() {}, remove() {}, scrollIntoView() {}, setSelectionRange() {},
    click: () => el.fire('click'),
    /** Give this element a child that querySelector will find. */
    child(sel) {
      if (!children.has(sel)) children.set(sel, fakeElement(sel));
      return children.get(sel);
    },
    fire(type, event = {}) {
      const evt = { type, target: el, preventDefault() {}, stopPropagation() {}, ...event };
      const direct = el[`on${type}`];
      return Promise.all([...(direct ? [direct] : []), ...(el.handlers[type] || [])].map((fn) => fn(evt)));
    },
  };
  return el;
}

const reply = (data, status = 200) => new Response(JSON.stringify(data), { status });

export async function loadApp({ sessions = [], health = {}, config = {} } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-app-harness-'));
  await fs.cp(new URL('lib/', uiDir), path.join(dir, 'lib'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  const source = await fs.readFile(new URL('app.js', uiDir), 'utf8');
  await fs.writeFile(path.join(dir, 'app.js'), `${source}\nexport { ${EXPORTS.join(', ')} };\n`);

  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, fakeElement(selector));
    return elements.get(selector);
  };
  $('#composer-mode-select').value = 'auto';
  const page = fakeElement('window');
  const documentEl = fakeElement('document');
  const stored = new Map();
  const timers = new Set();
  const track = (start) => (...args) => {
    const timer = start(...args);
    timers.add(timer);
    return timer;
  };
  Object.assign(globalThis, {
    window: globalThis,
    location: { search: '?token=test' },
    addEventListener: page.addEventListener,
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (fn) => realSetTimeout(fn, 0),
    CSS: { escape: (s) => s },
    localStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) },
    setTimeout: track(realSetTimeout),
    setInterval: track(realSetInterval),
    document: Object.assign(documentEl, {
      querySelector: $,
      getElementById: (id) => $(`#${id}`),
      createElement: () => fakeElement('new'),
      body: fakeElement('body'),
      documentElement: fakeElement('html'),
      activeElement: null,
      visibilityState: 'visible',
      hidden: false,
      hasFocus: () => true,
    }),
  });

  // A tiny server: sessions live in `saved`, and each run is driven by the test.
  const saved = new Map(sessions.map((s) => [s.id, { title: s.id, mode: 'auto', cwd: '', messages: [], ...s }]));
  const calls = [];
  const runs = [];
  const overrides = [];
  let created = 0;
  const configNow = { provider: 'ollama', model: 'test-model', safetyMode: 'ask', numCtx: 8192, ...config };

  const startRun = (sessionId, body, signal) => {
    let controller;
    const stream = new ReadableStream({ start: (c) => { controller = c; } });
    const run = {
      sessionId, body, signal,
      send: (evt) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(evt)}\n\n`)),
      end: () => controller.close(),
      drop: () => controller.error(new Error('connection lost')),
    };
    runs.push(run);
    return new Response(stream);
  };

  globalThis.fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    for (const { test: matches, handler } of overrides) {
      if (matches.test(`${method} ${url}`)) {
        const result = await handler({ method, url, body });
        if (result !== undefined) return result;
      }
    }
    if (url === '/api/health') {
      return reply({ ok: true, config: configNow, configuredKeys: {}, presets: {}, ollama: { running: true, models: [], runningModels: [] }, system: { tools: {} }, ...health });
    }
    if (url === '/api/models/config') return reply({ ok: true, config: Object.assign(configNow, body), configuredKeys: {} });
    if (url === '/api/sessions' && method === 'GET') {
      return reply({ ok: true, sessions: [...saved.values()].map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length })) });
    }
    if (url === '/api/sessions') {
      const session = { id: `new-${++created}`, cwd: '', messages: [], mode: body.mode, title: body.title };
      saved.set(session.id, session);
      return reply({ ok: true, session });
    }
    const [, id, action] = /^\/api\/sessions\/([^/?]+)(?:\/(\w+))?$/.exec(url) || [];
    const session = saved.get(id);
    if (id && !session) return reply({ ok: false, error: 'Session not found' }, 404);
    if (action === 'run') return startRun(id, body, init.signal);
    if (action === 'truncate') session.messages = session.messages.slice(0, body.keepCount);
    else if (id && !action && method === 'PATCH') Object.assign(session, body);
    else if (id && !action && method === 'DELETE') saved.delete(id);
    return reply({ ok: true, ...(session ? { session } : {}) });
  };

  const app = await import(pathToFileURL(path.join(dir, 'app.js')).href);
  await until(() => calls.some((call) => call.url === '/api/suggestions') || app.state.uiReadyMs, 'the app to start');
  calls.length = 0;

  return {
    ...app, $, page, document: documentEl, calls, runs, saved, reply,
    /** Answer matching "METHOD url" requests; return undefined to fall through to the default. */
    on: (test, handler) => overrides.unshift({ test, handler }),
    toasts: () => $('#toast-container').appended.map((el) => el.textContent),
    /** Click a button inside a list that listens on its container. */
    clickIn: (container, cls, dataset = {}) => {
      const button = Object.assign(fakeElement(cls), { dataset });
      button.closest = (sel) => (sel.split(',').some((part) => part.trim() === cls) ? button : null);
      return $(container).fire('click', { target: button });
    },
    urls: (pattern) => calls.map((call) => `${call.method} ${call.url}`).filter((line) => pattern.test(line)),
    async close() {
      for (const run of runs) {
        try { run.end(); } catch { /* already ended */ }
      }
      await pause(20);
      for (const timer of timers) clearTimeout(timer);
      globalThis.setTimeout = realSetTimeout;
      globalThis.setInterval = realSetInterval;
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
