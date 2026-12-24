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
  const data = await readJsonWithDeadline(res, timeoutMs);
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

/**
 * Read a response body under the same deadline as the request itself. `fetch` resolving only
 * means the headers arrived: a handler that starts a reply and stalls while writing it, or a
 * half-open connection, leaves `res.json()` pending forever and the caller awaiting a reply
 * that will never come. A body that cannot be parsed still resolves to `{}` as before.
 */
async function readJsonWithDeadline(res, timeoutMs) {
  const body = res.json().catch(() => ({}));
  if (!(timeoutMs > 0)) return body;
  let timer = null;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([body, expiry]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long an SSE stream may go without a single byte before it is treated as dead.
 * A live agent turn flushes several events a second; only a wedged provider connection
 * stays silent this long, and without the cutoff the reply UI spins forever.
 */
export const DEFAULT_STREAM_IDLE_MS = 90_000;

/**
 * Consume an HTTP POST SSE endpoint cleanly via fetch ReadableStream.
 *
 * `options.idleMs` bounds the silence between chunks (it is not a total-run limit: long
 * tool runs keep streaming progress). Pass `options.onIdle` to be told when the watchdog
 * has been quiet that long but the stream is still open, so the caller can say so in the UI.
 * An idle timeout throws, so the caller's catch path ends the run instead of leaving it pending.
 */
export async function streamSse(url, body, onEvent, abortSignal, options = {}) {
  const { idleMs = DEFAULT_STREAM_IDLE_MS, onIdle } = options;
  const controller = new AbortController();
  const timeoutMessage = `The reply stream timed out after ${Math.round(idleMs / 1000)}s without data.`;
  let lastActivity = Date.now();
  let idleTimer = null;
  // Every wait races this promise, so a dead stream always settles even when the platform
  // ignores the abort signal on a pending body read (Node's ReadableStream does).
  let settleDead;
  const dead = new Promise((_, reject) => {
    settleDead = (reason) => reject(reason instanceof Error ? reason : new Error(timeoutMessage));
  });
  dead.catch(() => {}); // observed by the races below; never an unhandled rejection
  const cancelledByCaller = () => Boolean(abortSignal?.aborted);
  const cancel = () => {
    controller.abort();
    settleDead(Object.assign(new Error('The stream was cancelled.'), { name: 'AbortError' }));
  };
  if (abortSignal?.aborted) cancel();
  abortSignal?.addEventListener?.('abort', cancel, { once: true });
  const armIdleWatch = () => {
    if (!(idleMs > 0)) return;
    clearTimeout(idleTimer);
    const quietFor = Date.now() - lastActivity;
    idleTimer = setTimeout(() => {
      onIdle?.(Math.round((Date.now() - lastActivity) / 1000));
      // One more quiet period to let a merely slow reply finish before giving up.
      idleTimer = setTimeout(() => {
        controller.abort();
        settleDead();
      }, Math.max(0, idleMs - quietFor));
    }, Math.max(0, idleMs - quietFor));
  };

  let res;
  try {
    res = await Promise.race([
      fetchWithDeadline(
        url,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(body),
          signal: controller.signal,
        },
        idleMs
      ),
      dead,
    ]);
  } catch (err) {
    clearTimeout(idleTimer);
    abortSignal?.removeEventListener?.('abort', cancel);
    if (controller.signal.aborted && !cancelledByCaller()) throw new Error(timeoutMessage);
    throw err;
  }

  const closeStream = () => {
    clearTimeout(idleTimer);
    abortSignal?.removeEventListener?.('abort', cancel);
  };

  if (!res.ok) {
    // An error status can still carry a body that never finishes. The idle watchdog is armed
    // here for the same reason it guards the stream: without it the caller would wait forever
    // just to read the reason a request failed, with no way out but quitting.
    try {
      const err = await Promise.race([
        // No readable reason (an empty or stalled body): fall through to the one message
        // shape below so every stream failure reads the same way.
        readJsonWithDeadline(res, idleMs).catch(() => ({})),
        dead,
      ]);
      throw new Error(err.error || `Stream request failed (${res.status})`);
    } finally {
      closeStream();
    }
  }

  // Only after the error path: getReader() locks the body, and a locked body cannot be read
  // as JSON — the server's own reason would then be lost behind the fallback message.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  armIdleWatch();

  while (true) {
    let chunk;
    try {
      chunk = await Promise.race([reader.read(), dead]);
    } catch (err) {
      closeStream();
      if (controller.signal.aborted && !cancelledByCaller()) throw new Error(timeoutMessage);
      throw err;
    }
    const { done, value } = chunk;
    if (!done) {
      lastActivity = Date.now();
      armIdleWatch();
    }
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
  closeStream();
}

export function hasSwiftBridge() {
  return Boolean(window.webkit?.messageHandlers?.localgravity);
}

export function postSwiftAction(type, payload = {}) {
  if (!hasSwiftBridge()) return false;
  window.webkit.messageHandlers.localgravity.postMessage({ type, ...payload });
  return true;
}
