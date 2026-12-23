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
  let giveUp;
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
    // A turn that is never stopped would hang the test, so give up on it and clean up.
    await Promise.race([
      body({ id: session.id, call, startTurn, saved: () => loadSession(session.id, paths) }),
      new Promise((_, reject) => {
        giveUp = setTimeout(() => reject(new Error('the turn never ended')), 10_000);
      }),
    ]);
  } finally {
    clearTimeout(giveUp);
    for (const turn of turns) turn.finish();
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

test('a rename, pin and mode change made during a reply survive it', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { finish, done } = await startTurn();
    const res = await call('PATCH', `/${id}`, { title: 'My name', pinned: true, mode: 'writer' });
    assert.equal((await res.json()).session.title, 'My name');
    finish();
    await done;
    const session = await saved();
    assert.deepEqual([session.title, session.pinned, session.mode], ['My name', true, 'writer']);
    assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant'], 'the reply must be kept too');
  });
});

test('a chat deleted during a reply stays deleted', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { done } = await startTurn();
    assert.equal((await (await call('DELETE', `/${id}`)).json()).deleted, true);
    await done;
    assert.equal(await saved(), null);
  });
});

test('a chat deleted during a reply that is slow to stop is removed again afterwards', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { done } = await startTurn();
    await call('DELETE', `/${id}`);
    await done;
    await pause(50);
    assert.equal(await saved(), null);
  }, { saveDelayMs: 200, runSettleMs: 20 });
});

test('messages cannot be cut from a chat while it is replying', async () => {
  await withServer(async ({ id, call, startTurn, saved }) => {
    const { finish, done } = await startTurn();
    for (const [action, payload] of [['truncate', { keepCount: 0 }], ['compact']]) {
      const res = await call('POST', `/${id}/${action}`, payload);
      assert.equal(res.status, 409, action);
      assert.match((await res.json()).error, /still replying/);
    }
    finish();
    await done;
    assert.equal((await saved()).messages.length, 2);
    assert.equal((await call('POST', `/${id}/truncate`, { keepCount: 0 })).status, 200);
    assert.equal((await saved()).messages.length, 0);
  });
});
