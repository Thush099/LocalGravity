import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { createAgentServer } from '../backend/server.mjs';

test('a chat run stops when its client disconnects', async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-chat-disconnect-'));
  const paths = getRuntimePaths(tmpHome);
  const authToken = 'chat-disconnect-token';
  let runSignal;
  let runStartedResolve;
  const runStarted = new Promise((resolve) => {
    runStartedResolve = resolve;
  });
  const srv = createAgentServer({
    authToken,
    paths,
    agendaNotifications: false,
    ensureOllamaFn: async () => {},
    warmModelFn: async () => ({ status: 'loaded' }),
    runAgentTurnFn: async ({ abortSignal }) => {
      runSignal = abortSignal;
      runStartedResolve();
      await new Promise((resolve) => {
        if (abortSignal.aborted) return resolve();
        abortSignal.addEventListener('abort', resolve, { once: true });
      });
    },
  });

  try {
    const { port } = await srv.start();
    const base = `http://127.0.0.1:${port}`;
    await fs.mkdir(paths.root, { recursive: true });
    await fs.writeFile(
      paths.configFile,
      JSON.stringify({ provider: 'ollama', model: 'qwen3.5:9b' }),
      'utf8'
    );
    const controller = new AbortController();
    const response = await fetch(`${base}/api/sessions/chat-drop/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Auth-Token': authToken },
      body: JSON.stringify({ message: 'Please summarise this change for the log' }),
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    await runStarted;
    assert.equal(runSignal.aborted, false);

    controller.abort();
    let timer;
    await Promise.race([
      new Promise((resolve) => {
        if (runSignal.aborted) return resolve();
        runSignal.addEventListener('abort', resolve, { once: true });
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('the run kept going after the chat client left')),
          2000
        );
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(runSignal.aborted, true);
  } finally {
    await srv.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});
