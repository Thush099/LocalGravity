import test from 'node:test';
import assert from 'node:assert/strict';

// api.js reads the auth token from the page URL at import time, so give it a minimal window
// before the module is loaded. Fetch itself is stubbed per test.
globalThis.window = { location: { search: '' } };

const { apiRequest, DEFAULT_REQUEST_TIMEOUT_MS } = await import('../ui/lib/api.js');

/**
 * Replace global fetch for one test, restoring the original afterwards. A handler that never
 * settles models a server that accepted the request but never answers.
 */
async function withFetch(handler, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

test('apiRequest rejects instead of hanging when the server never answers', async () => {
  await withFetch(
    (url, init) =>
      new Promise((resolve, reject) => {
        // Honour the abort like a real fetch, so the timeout path is exercised end to end.
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }),
    async () => {
      const started = Date.now();
      await assert.rejects(() => apiRequest('/api/slow', { timeoutMs: 50 }), /Request timed out after 0s/);
      assert.ok(Date.now() - started < 5000, 'the request must not wait for the caller to give up');
    }
  );
});

test('a caller-supplied signal still cancels the request', async () => {
  await withFetch(
    (url, init) =>
      new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }),
    async () => {
      const controller = new AbortController();
      const pending = apiRequest('/api/slow', { timeoutMs: 60_000, signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(pending, /aborted/);
    }
  );
});

test('the deadline is stripped from the fetch call and success is unchanged', async () => {
  await withFetch(
    () => Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
    async (calls) => {
      const data = await apiRequest('/api/fast', { timeoutMs: 5_000 });
      assert.deepEqual(data, { ok: true });
      assert.equal(calls.length, 1);
      assert.ok(calls[0].init.signal, 'the request must still carry an abort signal');
      assert.equal('timeoutMs' in calls[0].init, false, 'fetch must not receive the private option');
      assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 0);
    }
  );
});

test('an HTTP error keeps the server message', async () => {
  await withFetch(
    () => Promise.resolve(new Response(JSON.stringify({ error: 'model not found' }), { status: 404 })),
    async () => {
      await assert.rejects(() => apiRequest('/api/missing'), /model not found/);
    }
  );
});
