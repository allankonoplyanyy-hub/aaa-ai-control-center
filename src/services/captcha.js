/**
 * Captcha provider abstraction for registration bot-protection.
 *
 * Providers: "none" (dev default — skip), "turnstile" (Cloudflare), "hcaptcha".
 * Verification is server-side against the provider's siteverify endpoint using
 * CAPTCHA_SECRET. Real keys are inserted later; the abstraction is ready now.
 *
 * Policy:
 *   - Not configured (provider "none" or no secret): skip, UNLESS CAPTCHA_REQUIRED
 *     is set in production — then fail closed so prod never silently disables it.
 *   - Configured: a valid token is required.
 */
import { config } from "../config.js";
import { logger } from "../utils/logger.js";

const VERIFY_URL = {
  turnstile: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
  hcaptcha: "https://hcaptcha.com/siteverify"
};

/** True when a captcha token must be supplied+verified for registration. */
export function captchaRequired() {
  const { provider, secret, required } = config.captcha;
  if (provider !== "none" && secret) return true;      // configured => enforce
  if (required && config.env === "production") return true; // required but misconfigured => fail closed
  return false;
}

/** Verifies a captcha token. Returns { ok, reason?, skipped? }. Never throws. */
export async function verifyCaptcha(token, remoteIp) {
  const { provider, secret, required } = config.captcha;

  if (provider === "none" || !secret) {
    if (required && config.env === "production") return { ok: false, reason: "captcha_not_configured" };
    return { ok: true, skipped: true };
  }
  if (!token) return { ok: false, reason: "captcha_missing" };

  try {
    const body = new URLSearchParams({ secret, response: String(token) });
    if (remoteIp) body.set("remoteip", remoteIp);
    const r = await fetch(VERIFY_URL[provider], {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body
    });
    const j = await r.json().catch(() => ({}));
    if (j.success) return { ok: true };
    logger.warn("captcha.failed", { provider, errors: j["error-codes"] || [] });
    return { ok: false, reason: "captcha_failed" };
  } catch (e) {
    logger.warn("captcha.error", { provider, error: String(e?.message || e) });
    return { ok: false, reason: "captcha_error" };
  }
}
