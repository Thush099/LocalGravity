import net from 'node:net';
import nodeDns from 'node:dns/promises';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PRIVATE_HOST_MESSAGE = 'Refusing to fetch from local or private network hosts.';

function privateHostError() {
  const err = new Error(PRIVATE_HOST_MESSAGE);
  err.statusCode = 400;
  return err;
}

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 (this host)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function extractMappedIpv4FromIpv6(ip) {
  const lower = ip.toLowerCase();
  // Dotted form: ::ffff:127.0.0.1
  const dotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  // Hex form emitted by WHATWG URL parser: ::ffff:7f00:1 or ::ffff:7f00:0001
  const hex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isPrivateIpv6(rawIp) {
  const ip = rawIp.toLowerCase().split('%')[0];
  if (ip === '::' || ip === '::1') return true;
  const mappedV4 = extractMappedIpv4FromIpv6(ip);
  if (mappedV4) return isPrivateIpv4(mappedV4);
  const firstGroup = ip.split(':')[0];
  if (/^f[cd][0-9a-f]{2}$/.test(firstGroup)) return true; // fc00::/7 unique local
  if (/^fe[89ab][0-9a-f]$/.test(firstGroup)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}$/.test(firstGroup)) return true; // ff00::/8 multicast
  // Also catch zero-expanded loopback like 0:0:0:0:0:0:0:1 or 0000:...
  const groups = ip.split(':').filter((g) => g.length > 0);
  if (groups.every((g) => /^0+$/.test(g))) return true;
  if (groups.length > 1 && groups.slice(0, -1).every((g) => /^0+$/.test(g)) && /^0*1$/.test(groups[groups.length - 1])) {
    return true;
  }
  return false;
}

function isBlockedHost(hostname) {
  const bare = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!bare) return true;
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) {
    return true;
  }
  // Reject bare numeric hostnames (e.g. decimal IP 2130706433) if URL didn't already normalize them
  if (/^\d+$/.test(bare)) return true;

  const ipVer = net.isIP(bare);
  if (ipVer === 4) return isPrivateIpv4(bare);
  if (ipVer === 6) return isPrivateIpv6(bare);
  return false;
}

/**
 * Second half of the SSRF guard: a public-looking *name* can still resolve to a private
 * address — wildcard DNS such as `127.0.0.1.nip.io` / `localtest.me`, or a hostile rebind.
 * Resolve the name first and refuse when any answer is local or private, so `fetch` never
 * connects to the user's own machine or a cloud metadata endpoint.
 *
 * A resolution failure is not a bypass: `fetch` cannot connect without an address either, so
 * the lookup error is left for `fetch` to report instead of being disguised as a guard
 * rejection. The residual TOCTOU window (the name re-resolving between this check and the
 * connection) is documented rather than papered over; this closes the wildcard-DNS case.
 */
export async function assertHostResolvesPublic(hostname, { lookup = nodeDns.lookup } = {}) {
  const bare = String(hostname || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  // IP literals were already vetted synchronously; there is nothing to resolve.
  if (!bare || net.isIP(bare)) return;

  let records;
  try {
    records = await lookup(bare, { all: true, verbatim: true });
  } catch {
    return;
  }
  const answers = (Array.isArray(records) ? records : [records])
    .map((record) => String(record?.address || ''))
    .filter(Boolean);
  if (answers.length === 0) return;
  if (answers.some((address) => isBlockedHost(address))) {
    throw privateHostError();
  }
}

/**
 * Validate that a URL is an http/https target pointing to a public host (blocks SSRF to
 * loopback, link-local metadata endpoints, RFC1918, CGNAT, and private IPv6 ranges).
 */
export function assertPublicHttpUrl(rawUrl, label = 'URL') {
  const text = String(rawUrl || '').trim();
  if (!text) {
    const err = new Error(`A ${label} is required.`);
    err.statusCode = 400;
    throw err;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    const err = new Error(`Invalid URL: ${text}`);
    err.statusCode = 400;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error(`Only http:// and https:// URLs are supported.`);
    err.statusCode = 400;
    throw err;
  }
  if (isBlockedHost(parsed.hostname)) {
    throw privateHostError();
  }
  return parsed;
}

/**
 * Perform a public HTTP/HTTPS fetch while validating the initial URL and every redirect hop
 * against SSRF rules.
 */
export async function safePublicFetch(
  rawUrl,
  { fetchFn = globalThis.fetch, timeoutMs = 15000, maxRedirects = 5, headers, lookup = nodeDns.lookup } = {}
) {
  let current = assertPublicHttpUrl(rawUrl).toString();
  const signal = AbortSignal.timeout(timeoutMs);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    // Every hop is re-checked: a name that resolves privately is refused before connecting.
    await assertHostResolvesPublic(new URL(current).hostname, { lookup });
    const res = await fetchFn(current, {
      redirect: 'manual',
      signal,
      ...(headers ? { headers } : {}),
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers?.get?.('location');
      if (!location) return res;
      if (hop === maxRedirects) {
        throw new Error('Too many HTTP redirects.');
      }
      const nextUrl = new URL(location, current).toString();
      current = assertPublicHttpUrl(nextUrl).toString();
      try {
        await res.body?.cancel();
      } catch {
        // ignore already consumed body
      }
      continue;
    }

    return res;
  }

  throw new Error('Too many HTTP redirects.');
}

/**
 * Read a response body as text without ever buffering more than `maxBytes`.
 * A model-reachable URL can point at a huge or endlessly chunked response, and
 * `res.text()` would load all of it into memory before the caller slices it
 * down. Content-Length rejects oversized answers up front; the stream cap
 * handles lying or absent headers, cancelling the body as soon as the budget
 * is spent. Bodies without a readable stream (e.g. mocked responses) fall
 * back to a plain `text()` check.
 */
export async function readCappedText(res, maxBytes, label = 'Response') {
  const tooLarge = () => {
    const err = new Error(`${label} is larger than the ${Math.floor(maxBytes / 1024)} KB limit.`);
    err.statusCode = 413;
    return err;
  };
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {
      // Body may already be consumed or locked
    }
    throw tooLarge();
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw tooLarge();
    return text;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength ?? value.length ?? 0;
        chunks.push(value);
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Stream may already be closed
          }
          throw tooLarge();
        }
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released by cancel()
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength ?? chunk.length ?? 0;
  }
  return new TextDecoder().decode(merged);
}
