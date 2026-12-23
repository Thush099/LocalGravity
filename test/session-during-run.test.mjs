import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getRuntimePaths } from '../backend/state/paths.mjs';
import { loadSession, saveSession } from '../backend/state/storage.mjs';
import { createAgentServer } from '../backend/server.mjs';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A server whose agent turn is a stand-in: it saves the session object it was given when it
 * starts, waits for the test (or an abort), and saves the same object again, like the real loop.
 */
async function withServer(body, { saveDelayMs = 0, ...options } = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-during-run-'));
  const paths = getRuntimePaths(home);
  const turns = [];
  const srv = createAgentServer({
    authToken: 'during-run-token',
    paths,
    agendaNotifications: false,
    ...options,
    ensureOllamaFn: async () => {},
    warmModelFn: async () => ({ status: 'loaded' }),
    runAgentTurnFn: async ({ session, userMessage, abortSignal }) => {
      session.messages.push({ role: 'user', content: userMessage });
      await saveSession(session, paths);
      const turn = {};
      const finished = new Promise((resolve) => {
        turn.finish = resolve;
        abortSignal.addEventListener('abort', resolve, { once: true });
      });
      turns.push(turn);
      await finished;
      await pause(saveDelayMs);
      session.messages.push({ role: 'assistant', content: 'reply', ...(abortSignal.aborted ? { stoppedEarly: true } : {}) });
      await saveSession(session, paths);
    },
  });
  try {
    const { port } = await srv.start();
    const call = async (method, url, payload) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/sessions${url}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Auth-Token': 'during-run-token' },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      return res;
    };
    const { session } = await (await call('POST', '', { title: 'Before' })).json();
    const startTurn = async (message = 'explain the plan in detail') => {
      const count = turns.length;
      const response = await call('POST', `/${session.id}/run`, { message });
      while (!turns[count]) await pause(2);
      return { finish: turns[count].finish, done: response.text() };
    };
    await body({ id: session.id, call, startTurn, saved: () => loadSession(session.id, paths) });
  } finally {
    await srv.stop();
    await fs.rm(home, { recursive: true, force: true });
  }
}

test('cancel answers once the stopped turn has been saved', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { done } = await startTurn();
    assert.equal((await call('POST', `/${id}/cancel`)).status, 200);
    assert.equal((await saved()).messages.at(-1).stoppedEarly, true);
    await done;
  }, { saveDelayMs: 60 });
});

test('cancel does not wait for ever for a turn that is slow to stop', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { done } = await startTurn();
    await call('POST', `/${id}/cancel`);
    assert.equal((await saved()).messages.length, 1, 'cancel must answer before the slow turn is saved');
    await done;
  }, { saveDelayMs: 1500, runSettleMs: 50 });
});
