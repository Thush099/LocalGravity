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

test('apiRequest rejects when the body stalls after the headers arrive', async () => {
  // fetch resolving only proves the headers landed. A handler that starts a reply and then
  // stalls leaves res.json() pending, and without its own deadline the caller waits forever.
  await withFetch(
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"ok":'));
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      ),
    async () => {
      const started = Date.now();
      await assert.rejects(() => apiRequest('/api/half-answer', { timeoutMs: 50 }), /Request timed out after 0s/);
      assert.ok(Date.now() - started < 5000, 'the stalled body must not outlive the deadline');
    }
  );
});

test('apiRequest still returns the parsed body when the reply completes in time', async () => {
  await withFetch(
    () => Promise.resolve(new Response('{"ok":true,"items":[1,2]}', { status: 200 })),
    async () => {
      const data = await apiRequest('/api/fine', { timeoutMs: 2000 });
      assert.deepEqual(data, { ok: true, items: [1, 2] });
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

/** A Response whose body drips the given SSE frames, then optionally stalls forever. */
function sseResponse(frames, { stallAfter = true } = {}) {
  const encoder = new TextEncoder();
  let i = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(encoder.encode(frames[i++]));
        return;
      }
      if (!stallAfter) controller.close();
      // Otherwise: never resolve, modelling a provider that stopped talking mid-reply.
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('a stream that fails with a stalled error body still reports the failure', async () => {
  const { streamSse } = await import('../ui/lib/api.js');
  await withFetch(
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"error":'));
            },
          }),
          { status: 500 }
        )
      ),
    async () => {
      const started = Date.now();
      await assert.rejects(
        () => streamSse('/api/sessions/x/run', {}, () => {}, undefined, { idleMs: 60 }),
        /Stream request failed \(500\)/
      );
      assert.ok(Date.now() - started < 5000, 'reading the reason must be bounded too');
    }
  );
});

test('a stream that fails with a JSON message keeps the server reason', async () => {
  const { streamSse } = await import('../ui/lib/api.js');
  await withFetch(
    () => Promise.resolve(new Response('{"error":"Ollama is not running"}', { status: 503 })),
    async () => {
      await assert.rejects(
        () => streamSse('/api/sessions/x/run', {}, () => {}, undefined, { idleMs: 500 }),
        /Ollama is not running/
      );
    }
  );
});

test('a stream that delivers events then goes silent is reported, not awaited forever', async () => {
  const { streamSse } = await import('../ui/lib/api.js');
  const events = [];
  const idleNotices = [];
  await withFetch(
    () => Promise.resolve(sseResponse(['data: {"type":"text_delta","text":"hi"}\n\n'])),
    async () => {
      await assert.rejects(
        () =>
          streamSse('/api/sessions/x/run', {}, (evt) => events.push(evt), undefined, {
            idleMs: 80,
            onIdle: (s) => idleNotices.push(s),
          }),
        /reply stream timed out/
      );
    }
  );
  assert.deepEqual(events, [{ type: 'text_delta', text: 'hi' }], 'events that did arrive must still be delivered');
  assert.equal(idleNotices.length, 1, 'the user is told once that the stream went quiet');
});

test('a stream that keeps talking is never cut off, however long it runs', async () => {
  const { streamSse } = await import('../ui/lib/api.js');
  let remaining = 6;
  const events = [];
  await withFetch(
    () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            async pull(controller) {
              if (remaining > 0) {
                remaining -= 1;
                await new Promise((r) => setTimeout(r, 20));
                controller.enqueue(new TextEncoder().encode(`data: {"type":"text_delta","text":"${remaining}"}\n\n`));
              } else controller.close();
            },
          }),
          { status: 200 }
        )
      ),
    async () => {
      // 6 frames x 20ms = 120ms total, well past the 60ms idle limit: only silence counts.
      await streamSse('/api/sessions/x/run', {}, (evt) => events.push(evt), undefined, { idleMs: 60 });
    }
  );
  assert.equal(events.length, 6);
});

test('an idle stream can still be cancelled by the caller without a timeout message', async () => {
  const { streamSse } = await import('../ui/lib/api.js');
  await withFetch(
    () => Promise.resolve(sseResponse([])),
    async () => {
      const controller = new AbortController();
      const pending = streamSse('/api/sessions/x/run', {}, () => {}, controller.signal, { idleMs: 60_000 });
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(pending, (err) => err.name === 'AbortError');
    }
  );
});
