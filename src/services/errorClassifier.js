/**
 * Error classification (Phase 5): one stable vocabulary for logs, events,
 * metrics and alerts, so an operator can filter "what kind of failure is this"
 * without reading stack traces.
 */

export const ERROR_KINDS = [
  "auth_error",
  "csrf_error",
  "rate_limited",
  "validation_error",
  "provider_timeout",
  "provider_auth_error",
  "openai_error",
  "crm_error",
  "channel_error",
  "queue_error",
  "internal_error"
];

const TIMEOUT_RE = /timeout|timed?[ _-]?out|etimedout|econnreset|econnrefused|abort|socket hang up|fetch failed|network/i;
const AUTH_RE = /invalid[ _-]?(token|key|signature)|unauthorized|forbidden|access denied|expired token|401|403/i;

/**
 * @param {Error|string} error
 * @param {object} [ctx]  { scope?: "openai"|"crm"|"channel"|"queue"|"webhook"|..., status?: number, csrf?: boolean }
 * @returns {string} one of ERROR_KINDS
 */
export function classifyError(error, ctx = {}) {
  const msg = String(error?.message ?? error ?? "");
  const status = Number(ctx.status ?? error?.status ?? error?.statusCode ?? 0);

  if (ctx.csrf) return "csrf_error";
  if (status === 429 || /too many requests|rate.?limit/i.test(msg)) return "rate_limited";
  if (status === 401 || status === 403) return "auth_error";
  if (status === 400 || status === 413 || status === 422 || /invalid json|validation|required|too large/i.test(msg)) {
    return "validation_error";
  }

  const scope = String(ctx.scope || "").toLowerCase();
  const timeout = TIMEOUT_RE.test(msg);
  const providerAuth = AUTH_RE.test(msg);

  if (scope.includes("openai") || /openai/i.test(msg)) return "openai_error";
  if (scope.includes("bitrix") || scope.includes("crm")) return "crm_error";
  if (scope.includes("channel") || scope.includes("telegram") || scope.includes("instagram") || scope.includes("whatsapp")) {
    return providerAuth ? "provider_auth_error" : timeout ? "provider_timeout" : "channel_error";
  }
  if (scope.includes("queue") || scope.includes("job") || /no_handler/i.test(msg)) return "queue_error";
  if (timeout) return "provider_timeout";
  if (providerAuth) return "provider_auth_error";
  return "internal_error";
}
