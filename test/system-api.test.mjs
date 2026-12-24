import test from 'node:test';
// The reminder endpoint spawns a detached macOS notification. Running the suite
// should never surface one, so the kill switch is on for the whole file.
process.env.LOCALGRAVITY_DISABLE_NOTIFICATIONS = '1';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { createAgentServer } from '../backend/server.mjs';

test('system metrics and schedule APIs work over authenticated HTTP', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-system-api-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'secret-test-token-456';
  const srv = createAgentServer({ authToken, paths, skillHomeDir: tmpHome, unloadModelsFn: async () => ({ unloaded: [] }) });
  try {
    const { port } = await srv.start(0);
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'X-Auth-Token': authToken, 'Content-Type': 'application/json' };

    // System metrics: require auth, always report a metrics object.
    let res = await fetch(`${base}/api/system/metrics`);
    assert.equal(res.status, 401);
    res = await fetch(`${base}/api/system/metrics`, { headers });
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(typeof data.metrics, 'object');
    assert.ok(Array.isArray(data.metrics.disks));
    assert.ok(Array.isArray(data.metrics.processes));

    // Schedule CRUD.
    res = await fetch(`${base}/api/schedule`, { headers });
    data = await res.json();
    assert.equal(data.ok, true);
    assert.deepEqual(data.entries, []);

    res = await fetch(`${base}/api/schedule`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Deep work', time: '09:00', days: [1, 2, 3, 4, 5], durationMin: 90 }),
    });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.entry.title, 'Deep work');
    const entryId = data.entry.id;

    res = await fetch(`${base}/api/schedule`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ title: 'Bad', time: '99:99' }),
    });
    assert.equal(res.status, 400);

    res = await fetch(`${base}/api/schedule`, { headers });
    data = await res.json();
    assert.equal(data.entries.length, 1);
    assert.ok(Array.isArray(data.today));

    res = await fetch(`${base}/api/schedule/${entryId}`, { method: 'DELETE', headers });
    data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.entries.length, 0);

    res = await fetch(`${base}/api/schedule/${entryId}`, { method: 'DELETE', headers });
    assert.equal(res.status, 404);

    // Quick reminders: validate input, then schedule a real detached reminder.
    res = await fetch(`${base}/api/reminders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ minutes: 0, message: 'x' }),
    });
    assert.equal(res.status, 400);
    res = await fetch(`${base}/api/reminders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ minutes: 5, message: '   ' }),
    });
    assert.equal(res.status, 400);
    res = await fetch(`${base}/api/reminders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ minutes: 5, message: 'Stand up and stretch' }),
    });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.ok, true);
    assert.match(data.output, /Notifications are disabled/);

    // Privacy deep links accept only the known panes (never an arbitrary URL).
    res = await fetch(`${base}/api/system/privacy-pane`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pane: 'file:///etc/passwd' }),
    });
    assert.equal(res.status, 400);

    // Cross-origin mutation stays blocked.
    res = await fetch(`${base}/api/schedule`, {
      method: 'POST',
      headers: { ...headers, Origin: 'https://evil.example' },
      body: JSON.stringify({ title: 'X', time: '10:00' }),
    });
    assert.equal(res.status, 403);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

/** Start a server that reports `metrics` as this Mac's state, and pass fn a `call(method, path)`. */
async function withMetrics(metrics, options, fn) {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-metrics-api-'));
  await fs.writeFile(path.join(tmpHome, 'config.json'), JSON.stringify({ provider: 'ollama', model: 'test-model' }));
  const srv = createAgentServer({
    authToken: 'metrics-token',
    paths: getRuntimePaths(tmpHome),
    collectMetricsFn: async () => ({ timestamp: new Date().toISOString(), ...metrics }),
    ensureOllamaFn: async () => {},
    ...options,
  });
  try {
    const { port } = await srv.start(0);
    await fn(async (method, route) =>
      (await fetch(`http://127.0.0.1:${port}${route}`, { method, headers: { 'X-Auth-Token': 'metrics-token' } })).json()
    );
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
}

test('the storage trend follows the volume shown on the storage tile', async () => {
  const disks = [{ mount: '/', usedPercent: 48 }, { mount: '/System/Volumes/Data', usedPercent: 93 }];
  await withMetrics({ disks }, {}, async (call) => {
    const { history } = await call('GET', '/api/system/metrics');
    assert.equal(history[0].disk, 93);
  });
  await withMetrics({ disks: [] }, {}, async (call) => {
    const { history } = await call('GET', '/api/system/metrics');
    assert.equal(history[0].disk, null);
  });
});

test('a short-of-memory Mac unloads idle models, but not one that is or was just warming up', async () => {
  const metrics = { memory: { usedPercent: 95, swap: { usedBytes: 4 * 1024 ** 3 } } };
  let unloads = 0;
  const unloadModelsFn = async () => {
    unloads += 1;
  };
  await withMetrics(metrics, { unloadModelsFn }, async (call) => {
    await call('GET', '/api/system/metrics');
    assert.equal(unloads, 1, 'an idle model makes room');
  });

  unloads = 0;
  let finishWarmup;
  const warmModelFn = () => new Promise((resolve) => { finishWarmup = resolve; });
  await withMetrics(metrics, { unloadModelsFn, warmModelFn }, async (call) => {
    const status = async () => (await call('GET', '/api/models/ollama/warm/status?model=test-model')).status;
    await call('POST', '/api/models/ollama/warm');
    await call('GET', '/api/system/metrics');
    assert.equal(unloads, 0, 'the model is still loading');

    while (!finishWarmup) await new Promise((resolve) => setTimeout(resolve, 5));
    finishWarmup({ status: 'loaded' });
    while ((await status()) !== 'loaded') await new Promise((resolve) => setTimeout(resolve, 5));
    await call('GET', '/api/system/metrics');
    assert.equal(unloads, 0, 'the prompt it was loaded for is still being written');
  });
});

test('mistakes in a request are reported as such, not as server failures', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-status-api-'));
  const srv = createAgentServer({ authToken: 'status-token', paths: getRuntimePaths(tmpHome), agendaNotifications: false });
  try {
    const { port } = await srv.start(0);
    const call = async (method, route, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { 'X-Auth-Token': 'status-token', 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, ...(await res.json()) };
    };
    for (const [status, ...request] of [
      [400, 'POST', '/api/suggestions/dismiss', null],
      [400, 'POST', '/api/suggestions/dismiss', 'text'],
      [400, 'POST', '/api/skills', { name: 'Not Valid', instructions: 'x' }],
      [400, 'GET', '/api/skills/Not%20Valid'],
      [400, 'DELETE', '/api/skills/Not%20Valid'],
      [400, 'POST', '/api/knowledge', { name: '../up', content: 'x' }],
      [400, 'GET', '/api/knowledge/not%20valid'],
      [400, 'DELETE', '/api/knowledge/not%20valid'],
      [404, 'POST', '/api/automations/nobody/schedule', { enabled: false }],
      [400, 'POST', '/api/models/config', { numCtx: 'abc' }],
      [400, 'POST', '/api/models/config', { provider: 5 }],
    ]) {
      const reply = await call(...request);
      assert.equal(reply.status, status, `${request.slice(0, 2).join(' ')} ${JSON.stringify(request[2])}: ${reply.error}`);
      assert.equal(reply.ok, false);
      assert.ok(reply.error);
    }
    const { config } = await call('GET', '/api/models/config');
    assert.deepEqual([config.provider, config.numCtx], ['ollama', 8192], 'a refused setting is not saved');
    assert.equal((await call('POST', '/api/models/config', { numCtx: '16384' })).status, 200);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('live metrics say whether Ollama runs now, and never wait for its answer', async () => {
  let answer = () => new Promise(() => {});
  await withMetrics({}, { checkOllamaFn: () => answer() }, async (call) => {
    assert.equal((await call('GET', '/api/system/metrics')).ollama, null, 'no answer yet');
  });
  const loaded = { running: true, models: [], runningModels: [{ name: 'test-model' }] };
  answer = async () => loaded;
  await withMetrics({}, { checkOllamaFn: () => answer() }, async (call) => {
    await call('GET', '/api/system/metrics');
    assert.deepEqual((await call('GET', '/api/system/metrics')).ollama, loaded);
  });
});
