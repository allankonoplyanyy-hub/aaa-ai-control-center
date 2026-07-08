/**
 * Shared Meta (Instagram / WhatsApp) webhook helpers — verification + signature.
 * Pure functions, no network, no logging of secrets. Used by the per-company
 * webhook routes so both inbound paths share one tested implementation.
 */
import crypto from "crypto";

/**
 * Meta GET verification (hub.challenge handshake). Returns the challenge string to
 * echo back when mode=subscribe and the verify token matches; otherwise null.
 */
export function verifyMetaChallenge({ mode, verifyToken, challenge }, expectedToken) {
  if (mode === "subscribe" && challenge && expectedToken && verifyToken === expectedToken) {
    return String(challenge);
  }
  return null;
}

/**
 * Verify Meta's `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app
 * secret). If no app secret is configured the check is "not enforced" (returns
 * true) so dev/provider setups keep working; in production set metaAppSecret.
 */
export function metaSignatureValid(rawBody, header, appSecret) {
  if (!appSecret) return true; // not enforced when the company has no Meta app secret
  if (typeof header !== "string") return false;
  const [, theirHex] = header.includes("=") ? header.split("=") : ["sha256", header];
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  if (!/^[a-f0-9]+$/i.test(theirHex || "") || theirHex.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(theirHex, "hex"), Buffer.from(expected, "hex"));
}
