/**
 * Security response headers applied to EVERY response (JSON + static HTML), set
 * via res.setHeader() at the top of the request pipeline so they persist through
 * the various writeHead() calls downstream.
 *
 * CSP intentionally allows 'unsafe-inline' for script/style: the panel and the
 * marketing pages use inline <style>/<script>, so a nonce-based policy would break
 * them. Even so, default-src/object-src/base-uri/form-action/connect-src 'self'
 * block the main injection+exfiltration vectors. Tightening to nonces is a
 * documented follow-up (see docs/SECURITY_HARDENING.md).
 *
 * Clickjacking protection (frame-ancestors + X-Frame-Options) is enforced only in
 * production, so local tooling (preview iframes) is never blocked in dev.
 */
import { config } from "../config.js";

export function applySecurityHeaders(res) {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
  res.setHeader("cross-origin-opener-policy", "same-origin");

  const csp = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline'",
    "connect-src 'self'"
  ];

  if (config.env === "production") {
    csp.push("frame-ancestors 'self'");
    res.setHeader("x-frame-options", "SAMEORIGIN");
    if (config.security.hstsEnabled) {
      res.setHeader("strict-transport-security", `max-age=${config.security.hstsMaxAge}; includeSubDomains`);
    }
  }

  if (config.security.cspEnabled) res.setHeader("content-security-policy", csp.join("; "));
}
