import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertPublicHttpUrl,
  assertHostResolvesPublic,
  readCappedText,
  safePublicFetch,
} from '../backend/net-guard.mjs';
import { executeToolCall } from '../backend/tools/registry.mjs';

const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }];
const publicLookup = async () => PUBLIC_ADDRESS;
const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];

test('assertPublicHttpUrl allows public http/https URLs and blocks private/loopback/IPv6/non-http hosts', () => {
  assert.equal(assertPublicHttpUrl('https://example.com/docs/SKILL.md').hostname, 'example.com');
  assert.equal(assertPublicHttpUrl('http://raw.githubusercontent.com/a/b').hostname, 'raw.githubusercontent.com');
  // Transition forms that embed a public IPv4 stay allowed: the guard blocks targets, not shapes.
  assert.equal(assertPublicHttpUrl('http://[64:ff9b::808:808]/').hostname, '[64:ff9b::808:808]');
  assert.equal(assertPublicHttpUrl('http://[2002:808:808::1]/').hostname, '[2002:808:808::1]');

  const blocked = [
    '',
    'not a url',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'http://localhost:11434/api/tags',
    'http://sub.localhost/secret',
    'http://printer.local/status',
    'http://127.0.0.1:11434/api/tags',
    'http://127.1.2.3/',
    'http://0.0.0.0/',
    'http://10.0.0.1/',
    'http://172.16.5.10/',
    'http://172.31.255.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://[::1]:11434/',
    'http://[::]/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    // Deprecated and transition IPv6 forms embed an IPv4 target that can route to loopback.
    'http://[::7f00:1]/',
    'http://[::ffff:0:7f00:1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:7f00:1::1]/',
    'http://2130706433/',
  ];

  for (const url of blocked) {
    assert.throws(() => assertPublicHttpUrl(url), `Expected blocked URL: ${url}`);
  }
});

test('safePublicFetch blocks redirects to private hosts and allows safe public redirects', async () => {
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(url);
    if (url === 'https://example.com/redirect-private') {
      return new Response('', { status: 302, headers: { location: 'http://127.0.0.1:11434/api/tags' } });
    }
    if (url === 'https://example.com/redirect-ok') {
      return new Response('', { status: 301, headers: { location: '/final.txt' } });
    }
    if (url === 'https://example.com/final.txt') {
      return new Response('public ok', { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  await assert.rejects(
    () =>
      safePublicFetch('https://example.com/redirect-private', {
        fetchFn: fakeFetch,
        lookup: publicLookup,
      }),
    /local|private/i
  );

  const okRes = await safePublicFetch('https://example.com/redirect-ok', {
    fetchFn: fakeFetch,
    lookup: publicLookup,
  });
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), 'public ok');
  assert.deepEqual(seen, [
    'https://example.com/redirect-private',
    'https://example.com/redirect-ok',
    'https://example.com/final.txt',
  ]);
});

test('assertHostResolvesPublic refuses a name that resolves into a private range', async () => {
  await assert.rejects(
    () => assertHostResolvesPublic('127.0.0.1.nip.io', { lookup: loopbackLookup }),
    /local|private/i
  );
  // One bad answer among several is enough: a rebind only needs one.
  await assert.rejects(
    () =>
      assertHostResolvesPublic('mixed.example.com', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    /local|private/i
  );
  await assert.rejects(
    () =>
      assertHostResolvesPublic('v6.example.com', {
        lookup: async () => [{ address: 'fd12:3456::1', family: 6 }],
      }),
    /local|private/i
  );
  // A DNS answer in a transition form that tunnels to loopback is just as private.
  await assert.rejects(
    () =>
      assertHostResolvesPublic('v6-nat64.example.com', {
        lookup: async () => [{ address: '64:ff9b::7f00:1', family: 6 }],
      }),
    /local|private/i
  );
});

test('assertHostResolvesPublic allows public answers and never resolves IP literals', async () => {
  await assertHostResolvesPublic('example.com', { lookup: publicLookup });
  await assertHostResolvesPublic('93.184.216.34', {
    lookup: async () => {
      throw new Error('literals must not be resolved');
    },
  });
  // A resolver failure is left for fetch to report rather than called a guard rejection.
  await assertHostResolvesPublic('unresolvable.example', {
    lookup: async () => {
      throw new Error('ENOTFOUND');
    },
  });
});

test('safePublicFetch refuses a public-looking name that resolves to loopback before connecting', async () => {
  let called = false;
  await assert.rejects(
    () =>
      safePublicFetch('http://localtest.me/secret', {
        fetchFn: async () => {
          called = true;
          return new Response('should never run');
        },
        lookup: loopbackLookup,
      }),
    /local|private/i
  );
  assert.equal(called, false);
});

test('safePublicFetch re-checks the name on each redirect hop', async () => {
  const lookup = async (host) =>
    host === 'rebind.example.com' ? [{ address: '127.0.0.1', family: 4 }] : PUBLIC_ADDRESS;
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(url);
    return new Response('', {
      status: 302,
      headers: { location: 'http://rebind.example.com/admin' },
    });
  };

  await assert.rejects(
    () => safePublicFetch('https://example.com/start', { fetchFn: fakeFetch, lookup }),
    /local|private/i
  );
  assert.deepEqual(seen, ['https://example.com/start']);
});

test('fetch_url tool enforces SSRF guard on private and loopback URLs', async () => {
  let called = false;
  const res = await executeToolCall(
    { name: 'fetch_url', args: { url: 'http://127.0.0.1:11434/api/tags' } },
    {
      fetchFn: async () => {
        called = true;
        return new Response('should never run');
      },
    }
  );
  assert.equal(res.ok, false);
  assert.equal(called, false);
  assert.match(res.output, /local|private/i);
});

test('readCappedText refuses oversized bodies and decodes capped streams safely', async () => {
  // Declared Content-Length over the cap: rejected before the body is read.
  let cancelled = false;
  let textRead = false;
  const oversized = {
    headers: new Headers({ 'content-length': String(9 * 1024 * 1024) }),
    body: { cancel: async () => { cancelled = true; } },
    text: async () => { textRead = true; return 'x'; },
  };
  await assert.rejects(() => readCappedText(oversized, 512 * 1024, 'Page'), /larger than the 512 KB limit/);
  assert.equal(cancelled, true);
  assert.equal(textRead, false);

  // Chunked body without a (truthful) header: the stream cap stops it mid-flight.
  const stream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(64 * 1024).fill(0x61);
      for (let i = 0; i < 20; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  await assert.rejects(
    () => readCappedText(new Response(stream, { headers: { 'content-type': 'text/plain' } }), 512 * 1024),
    /larger than the 512 KB limit/
  );

  // Multi-byte characters split across chunk boundaries survive the reassembly.
  const bytes = new TextEncoder().encode('héllo — wörld');
  const split = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, 3));
      controller.enqueue(bytes.slice(3));
      controller.close();
    },
  });
  assert.equal(await readCappedText(new Response(split), 1024, 'Page'), 'héllo — wörld');

  // Mocked responses without a stream still fall back to text(), cap included.
  const plain = { headers: new Headers({}), body: null, text: async () => 'fine' };
  assert.equal(await readCappedText(plain, 1024, 'Page'), 'fine');
  const heavyText = 'x'.repeat(2000);
  const plainHeavy = { headers: new Headers({}), body: null, text: async () => heavyText };
  await assert.rejects(() => readCappedText(plainHeavy, 1024, 'Page'), /larger than the 1 KB limit/);
});

test('readCappedText can keep the start of a large body instead of refusing it', async () => {
  const body = () => new Response('é'.repeat(5000), { headers: { 'content-length': '10000' } });
  await assert.rejects(() => readCappedText(body(), 1023, 'Page'), /larger than/);
  // Cut between two bytes of one letter, which is left out rather than garbled.
  assert.equal(await readCappedText(body(), 1023, 'Page', { truncate: true }), 'é'.repeat(511));
  assert.equal(await readCappedText(new Response('short'), 1023, 'Page', { truncate: true }), 'short');
  const plain = { headers: new Headers({}), body: null, text: async () => 'x'.repeat(2000) };
  assert.equal((await readCappedText(plain, 1024, 'Page', { truncate: true })).length, 1024);
});

/** Fetch a made-up page through the tool, with no network. */
const fetchPage = (body, headers = { 'content-type': 'text/html' }) =>
  executeToolCall(
    { name: 'fetch_url', args: { url: 'https://example.com/page' } },
    { lookup: async () => [{ address: '93.184.216.34' }], fetchFn: async () => new Response(body, { headers }) }
  );

test('fetch_url reads the start of a page that never ends', async () => {
  let sent = 0;
  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) {
      sent += 64 * 1024;
      controller.enqueue(new TextEncoder().encode(sent === 64 * 1024 ? `<h1>Title</h1>${'A'.repeat(64 * 1024 - 14)}` : 'A'.repeat(64 * 1024)));
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = await fetchPage(endless);
  assert.equal(res.ok, true);
  assert.match(res.output, /^Title/);
  assert.match(res.output, /only the start/i);
  assert.ok(res.output.length < 13000);
  assert.ok(cancelled && sent < 4 * 1024 * 1024, `read ${sent} bytes`);

  const short = await fetchPage('<p>All of it</p>');
  assert.equal(short.output, 'All of it');
});

test('fetch_url keeps the text of a page and leaves its markup out', async () => {
  const page = `<!doctype html><head><STYLE>p { color: red }</STYLE><script>if (a < b) { x("</p>") }</script ></head>
<body><p class="a">One &amp; two</p><scripture>kept</scripture> 3 < 4 and 5 > 2 <br/>end</body><script>never closed`;
  const { output } = await fetchPage(page);
  assert.equal(output.replace(/\s+/g, ' '), 'One &amp; two kept 3 < 4 and 5 > 2 end');
});

test('fetch_url stays quick on pages made to be slow', async () => {
  const size = Number(process.env.SLOW_PAGE_SIZE) || 1024 * 1024;
  for (const unit of ['<', '<a', '<script>', '<script', '<style><', '</', '<!--', ' \t', '\n', '\n ', '>']) {
    const started = performance.now();
    await fetchPage(unit.repeat(size / unit.length));
    const took = performance.now() - started;
    assert.ok(took < 2000, `${JSON.stringify(unit)} took ${Math.round(took)} ms`);
  }
});
