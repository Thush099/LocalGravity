import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertPublicHttpUrl,
  assertHostResolvesPublic,
  safePublicFetch,
} from '../backend/net-guard.mjs';
import { executeToolCall } from '../backend/tools/registry.mjs';

const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }];
const publicLookup = async () => PUBLIC_ADDRESS;
const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];

test('assertPublicHttpUrl allows public http/https URLs and blocks private/loopback/IPv6/non-http hosts', () => {
  assert.equal(assertPublicHttpUrl('https://example.com/docs/SKILL.md').hostname, 'example.com');
  assert.equal(assertPublicHttpUrl('http://raw.githubusercontent.com/a/b').hostname, 'raw.githubusercontent.com');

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
