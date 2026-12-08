let runtimeToken = new URLSearchParams(window.location.search).get('token') || '';

export function setAuthToken(token) {
  if (token) runtimeToken = token;
}

export function getAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (runtimeToken) headers['X-Auth-Token'] = runtimeToken;
  return headers;
}

/**
 * fetch with a deadline. Without one, a request the server accepts but never answers
 * (a wedged handler, a half-open connection) leaves the caller awaiting forever, so a
 * retry loop, a "saving…" button or a poll never reports anything again. `options.timeoutMs`
 * is consumed here and never forwarded to fetch; pass `signal` when the caller also
 * needs its own cancellation.
 */
async function fetchWithDeadline(url, options, timeoutMs) {
  const { timeoutMs: _ignored, signal, ...init } = options;
  if (!(timeoutMs > 0)) return fetch(url, { ...init, signal });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const cancel = () => controller.abort();
  signal?.addEventListener?.('abort', cancel, { once: true });
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', cancel);
  }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export async function apiRequest(url, options = {}) {
  const { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = options;
  const res = await fetchWithDeadline(url, {
    ...options,
    credentials: 'same-origin',
    headers: getAuthHeaders({
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    }),
  }, timeoutMs);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/**
 * Consume an HTTP POST SSE endpoint cleanly via fetch ReadableStream.
 */
export async function streamSse(url, body, onEvent, abortSignal) {
  const res = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    signal: abortSignal,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `Stream request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const jsonStr = line.slice(5).trim();
        if (!jsonStr) continue;
        try {
          onEvent(JSON.parse(jsonStr));
        } catch {
          // Ignore malformed chunk
        }
      }
    }
  }
}

export function hasSwiftBridge() {
  return Boolean(window.webkit?.messageHandlers?.localgravity);
}

export function postSwiftAction(type, payload = {}) {
  if (!hasSwiftBridge()) return false;
  window.webkit.messageHandlers.localgravity.postMessage({ type, ...payload });
  return true;
}
