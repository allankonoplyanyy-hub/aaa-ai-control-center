/**
 * Unified HTTP client for external providers (Phase 6): Telegram, Instagram/Meta,
 * WhatsApp Cloud, Bitrix24, OpenAI, generic reply providers.
 *
 * One place decides what is retryable:
 *   retry     -> network errors, timeouts (AbortError), 408, 429, 5xx;
 *   NO retry  -> 400/401/403/404/422 and other 4xx (bad config/token/payload —
 *                retrying would only produce a dead-letter storm).
 *
 * providerCall() NEVER throws: it always returns the unified result, so callers
 * decide whether to throw (queue retry) or return a terminal failure. Reasons
 * are built from provider error bodies (Graph error.message, Telegram
 * description) and never include URLs or tokens.
 */
import { fetchWithTimeout, withRetry } from "../utils/retry.js";
import { logger } from "../utils/logger.js";

const DEFAULT_TIMEOUT_MS = 15_000;

/** 408/429/5xx are transient; everything else 4xx is a config/payload problem. */
export function retryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/** Map a provider failure to the stable error vocabulary (errorClassifier kinds). */
export function providerErrorKind({ provider, statusCode, message = "" }) {
  if (statusCode === 429) return "rate_limited";
  if (statusCode === 401 || statusCode === 403) return "provider_auth_error";
  if (statusCode === 400 || statusCode === 404 || statusCode === 422) return "validation_error";
  if (statusCode === 408 || /abort|timeout|timed?[ _-]?out|network|fetch failed|econn/i.test(message)) return "provider_timeout";
  const p = String(provider || "").toLowerCase();
  if (p.includes("openai")) return "openai_error";
  if (p.includes("bitrix") || p.includes("crm")) return "crm_error";
  return "channel_error";
}

/** Short, token-free human reason from a provider response body. */
function reasonFromBody(provider, statusCode, data) {
  const msg = data?.error?.message || data?.description || data?.error_description || "";
  return `${provider} ${statusCode}${msg ? `: ${String(msg).slice(0, 160)}` : ""}`;
}

/**
 * Unified provider call.
 * @returns {Promise<{ok:boolean, statusCode:number, data:any, provider:string,
 *   reason:string, errorKind?:string, retryable?:boolean, attempts:number}>}
 */
export async function providerCall({ provider, url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS, retries = 2, baseDelayMs = 400 }) {
  let attempts = 0;
  try {
    const res = await withRetry(
      async () => {
        attempts += 1;
        const r = await fetchWithTimeout(url, options, timeoutMs);
        if (!r.ok && retryableStatus(r.status)) {
          // Throw INSIDE withRetry so transient HTTP statuses get retried.
          const body = await r.json().catch(() => ({}));
          throw Object.assign(new Error(reasonFromBody(provider, r.status, body)), { statusCode: r.status, _body: body });
        }
        return r;
      },
      {
        retries,
        baseDelayMs,
        shouldRetry: (error) => error?.statusCode === undefined || retryableStatus(error.statusCode),
        onRetry: (error, attempt, delay) => logger.warn("provider.retry", { provider, attempt, delayMs: delay, statusCode: error?.statusCode || 0 })
      }
    );

    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, statusCode: res.status, data, provider, reason: "ok", attempts };
    }
    // Non-retryable HTTP failure (4xx config/token/payload): terminal, no throw.
    const reason = reasonFromBody(provider, res.status, data);
    return {
      ok: false,
      statusCode: res.status,
      data,
      provider,
      reason,
      errorKind: providerErrorKind({ provider, statusCode: res.status, message: reason }),
      retryable: false,
      attempts
    };
  } catch (error) {
    // Retries exhausted (transient HTTP) or network/timeout failure.
    const statusCode = Number(error?.statusCode) || 0;
    const message = String(error?.message || error);
    return {
      ok: false,
      statusCode,
      data: error?._body || {},
      provider,
      reason: statusCode ? message.slice(0, 200) : `${provider} network: ${message.slice(0, 160)}`,
      errorKind: providerErrorKind({ provider, statusCode, message }),
      retryable: true,
      attempts
    };
  }
}

/**
 * Bridge for queue-driven senders: success passes through; RETRYABLE failure
 * throws (so the durable queue retries and dead-letters); terminal failure is
 * returned as-is for the caller to surface (event + alert, no retry storm).
 */
export function throwIfRetryable(result) {
  if (result.ok || !result.retryable) return result;
  throw Object.assign(new Error(result.reason), {
    statusCode: result.statusCode,
    errorKind: result.errorKind,
    retryable: true
  });
}
