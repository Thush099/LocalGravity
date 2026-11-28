const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_BASE_DELAY_MS = 400;
const MAX_DELAY_MS = 4000;

function retryDelayMs(response, attempt, baseDelayMs) {
  const retryAfter = response?.headers?.get?.('retry-after');
  if (retryAfter !== null && retryAfter !== undefined) {
    const seconds = Number(String(retryAfter).trim());
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_DELAY_MS);
    }
  }
  return Math.min(baseDelayMs * (attempt + 1), MAX_DELAY_MS);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch a provider endpoint, retrying on 429/5xx and on transient network failures
 * (reset socket, refused connection, DNS blip) so a hiccup does not surface as a failed
 * agent turn. The request body is a string, so the exact same payload can be replayed
 * safely. The caller's own cancellation (AbortError) is never retried.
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
      await sleep(retryDelayMs(null, attempt, baseDelayMs));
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
      await sleep(delay);
    }
    if (options.signal?.aborted) {
      return response;
    }
  }
}
