import crypto from "crypto";
import { config, safeEqual } from "../config.js";

/**
 * Verifies Meta's X-Hub-Signature-256 header (HMAC-SHA256 of the raw body using the app secret).
 * Returns { ok, reason }. If META_APP_SECRET is not configured the check is treated as
 * "not enforced" here and the decision is delegated to the caller / requireWebhookSignature.
 */
export function verifyMetaSignature(req, rawBody) {
  const appSecret = config.metaAppSecret;
  if (!appSecret) {
    return { ok: !config.requireWebhookSignature, reason: "META_APP_SECRET not set" };
  }

  const header = req.headers["x-hub-signature-256"] || req.headers["x-hub-signature"];
  if (!header || typeof header !== "string") {
    return { ok: false, reason: "missing X-Hub-Signature-256 header" };
  }

  const [algo, theirHex] = header.includes("=") ? header.split("=") : ["sha256", header];
  const hashAlgo = algo === "sha1" ? "sha1" : "sha256";
  const expected = crypto.createHmac(hashAlgo, appSecret).update(rawBody).digest("hex");

  if (!isHex(theirHex) || theirHex.length !== expected.length) {
    return { ok: false, reason: "signature length mismatch" };
  }

  const theirBuffer = Buffer.from(theirHex, "hex");
  const expectedBuffer = Buffer.from(expected, "hex");
  if (theirBuffer.length !== expectedBuffer.length) {
    return { ok: false, reason: "signature length mismatch" };
  }

  const ok = crypto.timingSafeEqual(theirBuffer, expectedBuffer);
  return { ok, reason: ok ? "verified" : "signature mismatch" };
}

/** Verifies a shared secret header for generic (non-Meta) provider webhooks. */
export function verifyProviderSecret(req) {
  const expected = config.providerWebhookSecret;
  if (!expected) {
    return { ok: !config.requireWebhookSignature, reason: "PROVIDER_WEBHOOK_SECRET not set" };
  }
  const provided =
    req.headers["x-aaa-provider-secret"] ||
    req.headers["x-provider-secret"] ||
    req.headers["x-webhook-secret"];
  const ok = typeof provided === "string" && safeEqual(provided, expected);
  return { ok, reason: ok ? "verified" : "invalid provider secret" };
}

/**
 * Verifies the emergency admin secret (header x-aaa-secret) in constant time.
 * The old `x-aaa-dev-admin` browser bypass has been removed: if no WEBHOOK_SECRET
 * is configured, admin access is DENIED here — use operator login (Bearer token)
 * or set WEBHOOK_SECRET. This closes the latent bypass on non-production hosts.
 */
export function verifyAdminSecret(req) {
  const expected = config.webhookSecret;
  if (!expected) return false;
  const provided = req.headers["x-aaa-secret"];
  return typeof provided === "string" && safeEqual(provided, expected);
}

/** Extracts the best-effort client IP, honoring X-Forwarded-For only when trustProxy is on. */
export function clientIp(req) {
  if (config.trustProxy) {
    const fwd = req.headers["x-forwarded-for"];
    if (typeof fwd === "string" && fwd.length > 0) {
      return fwd.split(",")[0].trim();
    }
  }
  return req.socket?.remoteAddress || "unknown";
}
function isHex(value) {
  return typeof value === "string" && /^[a-f0-9]+$/i.test(value);
}

