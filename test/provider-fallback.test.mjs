import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveProviderChatFn } from '../backend/agent/loop.mjs';

function streamResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

function stubFetch(steps) {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    const step = steps[Math.min(calls, steps.length - 1)];
    calls += 1;
    if (typeof step === 'function') return step();
    return step;
  };
  return {
    restore: () => {
      globalThis.fetch = original;
    },
    calls: () => calls,
  };
}

const okStream = () =>
  streamResponse(['data: {"choices":[{"delta":{"content":"fallback ok"}}]}\n\n', 'data: [DONE]\n\n']);
const badRequest = () => new Response('nope', { status: 400 });

const baseConfig = {
  provider: 'custom',
  customBaseUrl: 'http://primary.test/v1',
  apiKey: 'k',
  model: 'primary-model',
  fallbackProviders: [{ provider: 'custom', model: 'fallback-model' }],
};

test('provider fallback chain fails over when the primary provider errors', async () => {
  const stub = stubFetch([badRequest(), okStream()]);
  try {
    const events = [];
    const fn = resolveProviderChatFn(baseConfig);
    const result = await fn({
      messages: [{ role: 'user', content: 'hi' }],
      onEvent: (e) => events.push(e),
    });
    assert.equal(result.content, 'fallback ok');
    assert.equal(stub.calls(), 2);
    assert.ok(events.some((e) => e.type === 'text_delta' && e.text.includes('Trying fallback')));
  } finally {
    stub.restore();
  }
});

test('provider fallback chain surfaces the error when every provider fails', async () => {
  const stub = stubFetch([badRequest(), badRequest()]);
  try {
    const fn = resolveProviderChatFn(baseConfig);
    await assert.rejects(
      () => fn({ messages: [{ role: 'user', content: 'hi' }] }),
      /Provider error \(400\)/
    );
    assert.equal(stub.calls(), 2);
  } finally {
    stub.restore();
  }
});

test('a user abort never fails over to a fallback provider', async () => {
  const controller = new AbortController();
  const stub = stubFetch([
    () => {
      controller.abort();
      return badRequest();
    },
  ]);
  try {
    const events = [];
    const fn = resolveProviderChatFn(baseConfig);
    await assert.rejects(() =>
      fn({
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
        onEvent: (e) => events.push(e),
      })
    );
    assert.equal(stub.calls(), 1);
    assert.ok(!events.some((e) => e.text && e.text.includes('Trying fallback')));
  } finally {
    stub.restore();
  }
});
