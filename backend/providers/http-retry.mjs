const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_BASE_DELAY_MS = 400;
const MAX_DELAY_MS = 4000;

/**
 * How long to wait before the next attempt, in ms. `Retry-After` arrives either as
 * delta-seconds or as an HTTP-date (RFC 9110); both are honoured, capped at MAX_DELAY_MS.
 * A date already in the past means "retry now" (0). Malformed or empty values are ignored
 * and the standard backoff applies. `now` is injectable so the date branch is unit-testable.
 */
export function retryDelayMs(response, attempt, baseDelayMs, now = Date.now()) {
  const retryAfter = response?.headers?.get?.('retry-after');
  const header = retryAfter === null || retryAfter === undefined ? '' : String(retryAfter).trim();
  if (header !== '') {
    // RFC 9110 delta-seconds is digits only; Number() would also accept '0x10', '1e3'
    // and '+5', turning a malformed header into a multi-second stall.
    if (/^\d+(?:\.\d+)?$/.test(header)) {
      return Math.min(Number(header) * 1000, MAX_DELAY_MS);
    }
    // Only strings with letters can be an HTTP-date; this keeps odd values like '13:45:00'
    // from being guessed at by Date.parse and is itself capped like the seconds form.
    if (/[a-zA-Z]/.test(header)) {
      const timestamp = Date.parse(header);
      if (!Number.isNaN(timestamp)) {
        return Math.min(Math.max(timestamp - now, 0), MAX_DELAY_MS);
      }
    }
  }
  return Math.min(baseDelayMs * (attempt + 1), MAX_DELAY_MS);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The error a cancelled caller should see, keeping the signal's own reason when it has one. */
function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * Wait the requested delay, but stop waiting the moment the caller aborts. Without this
 * a cancel during the backoff — up to MAX_DELAY_MS — went unnoticed until the timer
 * fired, so a stopped turn kept a provider request pending for seconds after the user
 * asked it to end.
 */
function waitForRetry(ms, signal) {
  if (!signal || typeof signal.addEventListener !== 'function') return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Fetch a provider endpoint, retrying on 429/5xx and on transient network failures
 * (reset socket, refused connection, DNS blip) so a hiccup does not surface as a failed
 * agent turn. The request body is a string, so the exact same payload can be replayed
 * safely. The caller's own cancellation (AbortError) is never retried, and an abort
 * during a backoff ends the call at once instead of waiting the delay out.
 */
export async function fetchWithRetry(
  fetchImpl,
  url,
  options = {},
  { maxRetries = DEFAULT_MAX_RETRIES, baseDelayMs = DEFAULT_BASE_DELAY_MS } = {}
) {
  const doFetch = fetchImpl || globalThis.fetch;

  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await doFetch(url, options);
    } catch (error) {
      // A rejected fetch is a network-level failure, transient like a 5xx — retry it the
      // same way. An abort is the caller cancelling, so it is rethrown immediately.
      const aborted = options.signal?.aborted || error?.name === 'AbortError';
      if (aborted || attempt >= maxRetries) throw error;
      await waitForRetry(retryDelayMs(null, attempt, baseDelayMs), options.signal);
      if (options.signal?.aborted) throw abortError(options.signal);
      continue;
    }

    if (attempt >= maxRetries || !RETRYABLE_STATUSES.has(response.status)) {
      return response;
    }
    try {
      await response.body?.cancel();
    } catch {
      // Body may already be consumed or locked
    }
    const delay = retryDelayMs(response, attempt, baseDelayMs);
    if (delay > 0) {
      await waitForRetry(delay, options.signal);
    }
    // A cancel during the wait ends the call instead of handing back a 429/5xx the
    // caller would report as a provider failure.
    if (options.signal?.aborted) throw abortError(options.signal);
  }
}
