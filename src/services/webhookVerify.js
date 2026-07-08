/**
 * Per-company inbound webhook verification — one tested implementation for the
 * generic / telegram / instagram / whatsapp company webhook routes.
 *
 * Modes:
 *  - Company HAS a secret configured -> the request MUST carry the correct
 *    secret/signature (unchanged behaviour).
 *  - Company has NO secret configured:
 *      strict=false (default, pilots): accept — the operator has not finished
 *        channel setup yet and demo/pilot traffic must keep flowing;
 *      strict=true (REQUIRE_WEBHOOK_SIGNATURE=1, production): REJECT — an
 *        unauthenticated POST must never inject messages, burn the company's
 *        OpenAI budget or spam its CRM/Telegram.
 *
 * Pure function: no network, no repo, never logs secret values.
 */
import { safeEqual } from "../config.js";
import { metaSignatureValid } from "./metaWebhook.js";

/**
 * @param {object} p
 * @param {"generic"|"telegram"|"instagram"|"whatsapp"} p.channel
 * @param {object} p.runtime  resolved company runtime (decrypted secrets)
 * @param {object} p.headers  incoming request headers (lowercased keys)
 * @param {string|Buffer} p.raw raw request body (needed for Meta HMAC)
 * @param {boolean} p.strict  config.requireWebhookSignature
 * @returns {{ ok: boolean, reason: string }}
 */
export function verifyCompanyWebhook({ channel, runtime = {}, headers = {}, raw = "", strict = false }) {
  if (channel === "generic") {
    const secret = runtime["providerWebhookSecret"];
    if (!secret) return unconfigured(strict, "generic_secret_not_set");
    const provided = headers["x-aaa-provider-secret"] || headers["x-webhook-secret"];
    const ok = typeof provided === "string" && safeEqual(provided, secret);
    return { ok, reason: ok ? "verified" : "invalid_secret" };
  }

  if (channel === "telegram") {
    const expected = runtime["telegram.webhookSecret"];
    if (!expected) return unconfigured(strict, "telegram_secret_not_set");
    const provided = headers["x-telegram-bot-api-secret-token"];
    const ok = typeof provided === "string" && safeEqual(provided, expected);
    return { ok, reason: ok ? "verified" : "invalid_secret" };
  }

  // instagram / whatsapp — Meta X-Hub-Signature-256 with the company's app secret.
  const appSecret = runtime["metaAppSecret"];
  if (!appSecret) return unconfigured(strict, "meta_app_secret_not_set");
  const ok = metaSignatureValid(raw, headers["x-hub-signature-256"], appSecret);
  return { ok, reason: ok ? "verified" : "invalid_signature" };
}

function unconfigured(strict, reason) {
  return strict
    ? { ok: false, reason: `${reason}_strict` }
    : { ok: true, reason };
}
