import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { createAgentServer } from '../backend/server.mjs';

test('changing the selected model cancels its pending Ollama warm-up', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-model-warmup-cancel-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'warmup-cancel-test-token';
  let warmStartedResolve;
  let warmSignal;
  const warmStarted = new Promise((resolve) => {
    warmStartedResolve = resolve;
  });
  const srv = createAgentServer({
    authToken,
    paths,
    agendaNotifications: false,
    ensureOllamaFn: async () => {},
    warmModelFn: (_model, { signal }) => {
      warmSignal = signal;
      warmStartedResolve();
      return new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve({ status: 'aborted' }), { once: true });
      });
    },
  });

  try {
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(paths.configFile, JSON.stringify({ provider: 'ollama', model: 'qwen3.5:9b' }));
    const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': authToken };
    const warm = await fetch(`${base}/api/models/ollama/warm`, { method: 'POST', headers, body: '{}' });
    assert.equal(warm.status, 202);
    await warmStarted;

    const changed = await fetch(`${base}/api/models/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider: 'ollama', model: 'qwen3.5:4b' }),
    });

    assert.equal(changed.status, 200);
    assert.equal(warmSignal.aborted, true);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('concurrent model config updates preserve settings and apply API key removals', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-config-concurrent-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'config-concurrent-test-token';
  const srv = createAgentServer({ authToken, paths, agendaNotifications: false });

  try {
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': authToken };
    const postConfig = (patch) => fetch(`${base}/api/models/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify(patch),
    });

    const responses = await Promise.all([
      postConfig({ thinking: true, apiKeys: { openrouter: 'first-key' } }),
      postConfig({ safetyMode: 'off', apiKeys: { anthropic: 'second-key' } }),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);

    let saved = JSON.parse(await fs.readFile(paths.configFile, 'utf8'));
    assert.equal(saved.thinking, true);
    assert.equal(saved.safetyMode, 'off');
    assert.deepEqual(saved.apiKeys, { openrouter: 'first-key', anthropic: 'second-key' });

    const removed = await postConfig({ apiKeys: { openrouter: null } });
    assert.equal(removed.status, 200);
    saved = JSON.parse(await fs.readFile(paths.configFile, 'utf8'));
    assert.deepEqual(saved.apiKeys, { anthropic: 'second-key' });

    Object.defineProperty(saved.apiKeys, '__proto__', {
      value: 'special-key', enumerable: true, configurable: true, writable: true,
    });
    await fs.writeFile(paths.configFile, JSON.stringify(saved));
    const touched = new Date(Date.now() + 1000);
    await fs.utimes(paths.configFile, touched, touched);
    const removedSpecial = await postConfig(JSON.parse('{"apiKeys":{"__proto__":null}}'));
    assert.equal(removedSpecial.status, 200);
    saved = JSON.parse(await fs.readFile(paths.configFile, 'utf8'));
    assert.equal(Object.hasOwn(saved.apiKeys, '__proto__'), false);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('Ollama warm-up status reports pending, failed, and successful model loads', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-model-warmup-status-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'warmup-status-test-token';
  let rejectWarm;
  let warmCalls = 0;
  const srv = createAgentServer({
    authToken,
    paths,
    agendaNotifications: false,
    ensureOllamaFn: async () => {},
    warmModelFn: () => {
      warmCalls++;
      if (warmCalls === 1) {
        return new Promise((resolve, reject) => {
          rejectWarm = reject;
        });
      }
      if (warmCalls === 3) return Promise.resolve({ status: 'unavailable' });
      return Promise.resolve({ status: 'loaded' });
    },
    unloadModelsFn: async () => ({ unloaded: ['qwen3.5:9b'] }),
  });

  try {
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(paths.configFile, JSON.stringify({ provider: 'ollama', model: 'qwen3.5:9b' }));
    const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': authToken };
    const warm = () => fetch(`${base}/api/models/ollama/warm`, { method: 'POST', headers, body: '{}' });
    const statusResponse = () => fetch(`${base}/api/models/ollama/warm/status?model=qwen3.5%3A9b`, { headers });
    const status = () => statusResponse().then((res) => res.json());

    assert.equal((await fetch(`${base}/api/models/ollama/warm/status?model=qwen3.5%3A9b`)).status, 401);
    assert.equal((await warm()).status, 202);
    assert.equal((await status()).status, 'warming');

    rejectWarm(new Error('mock Ollama failure'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status()).status, 'failed');

    assert.equal((await warm()).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status()).status, 'loaded');

    assert.equal((await warm()).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status()).status, 'failed');
    assert.equal(warmCalls, 3);

    // An explicit unload evicts the model, so its warm-up status must fall back to idle.
    assert.equal((await warm()).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await status()).status, 'loaded');

    const unload = await fetch(`${base}/api/models/ollama/unload`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(unload.status, 200);
    assert.equal((await status()).status, 'idle');
    assert.equal(warmCalls, 4);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test('closing the model pull connection stops the download', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-model-pull-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'pull-test-token';
  const pullNames = [];
  let pullSignal;
  let resolveAborted;
  const aborted = new Promise((resolve) => {
    resolveAborted = resolve;
  });
  const srv = createAgentServer({
    authToken,
    paths,
    agendaNotifications: false,
    pullOllamaModelFn: (name, _onProgress, _baseUrl, options) => {
      pullNames.push(name);
      pullSignal = options?.signal;
      // Without a signal the download could never be stopped: never settle, like a real
      // pull that runs on after the window that started it is gone.
      if (!pullSignal) return new Promise(() => {});
      return new Promise((_resolve, reject) => {
        pullSignal.addEventListener(
          'abort',
          () => {
            resolveAborted();
            const err = new Error('pull cancelled');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });
    },
  });

  try {
    const { port } = await srv.start();
    const base = 'http://127.0.0.1:' + port;
    const client = new AbortController();
    const response = await fetch(base + '/api/models/ollama/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': authToken },
      body: JSON.stringify({ name: 'qwen3.5:9b' }),
      signal: client.signal,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(pullNames, ['qwen3.5:9b']);
    assert.equal(pullSignal?.aborted, false);

    // Quitting the app or reloading the window drops the SSE connection mid-pull.
    client.abort();
    let timer;
    try {
      await Promise.race([
        aborted,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('the pull kept running after the client left')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    assert.equal(pullSignal.aborted, true);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
