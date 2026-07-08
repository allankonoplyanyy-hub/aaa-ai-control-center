/** fetch() with an AbortController-based timeout. Throws on timeout/network error. */
export async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs an async function with exponential backoff + jitter.
 * `shouldRetry(error, attempt)` lets callers skip retries for non-retryable errors.
 */
export async function withRetry(fn, options = {}) {
  const {
    retries = 3,
    baseDelayMs = 500,
    maxDelayMs = 10_000,
    shouldRetry = () => true,
    onRetry = () => {}
  } = options;

  let attempt = 0;
  // total tries = retries + 1
  for (;;) {
    try {
      return await fn(attempt);
    } catch (error) {
      attempt += 1;
      if (attempt > retries || !shouldRetry(error, attempt)) {
        throw error;
      }
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const jitter = Math.floor(Math.random() * (backoff / 2));
      const delay = backoff + jitter;
      onRetry(error, attempt, delay);
      await sleep(delay);
    }
  }
}

/** Treats network errors, timeouts and 429/5xx HTTP statuses as retryable. */
export function isRetryableHttp(error) {
  if (error?.name === "AbortError") return true;
  if (error?.statusCode === 429) return true;
  if (typeof error?.statusCode === "number" && error.statusCode >= 500) return true;
  // Generic network failures from fetch (no statusCode attached).
  return error?.statusCode === undefined;
}
