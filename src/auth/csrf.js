/**
 * CSRF protection for the browser (cookie-auth) mode — double-submit cookie.
 *
 * Scope is deliberately narrow: a write request needs a CSRF header ONLY when it
 * is authenticated by the session COOKIE. Everything else keeps working as is:
 *  - Bearer-token requests (the current panel, automation) — a custom header
 *    cannot be forged cross-origin, so no CSRF token is needed;
 *  - GET/HEAD/OPTIONS — safe methods, never mutate;
 *  - requests without a session cookie (webhooks, widget, emergency secret,
 *    anonymous demo) — nothing to ride on, CSRF does not apply.
 *
 * Double submit: login (or GET /api/auth/csrf) sets a NON-HttpOnly csrf cookie
 * and returns the same value in JSON. The panel echoes it in the configured
 * header; we compare header vs cookie in constant time. A cross-site attacker
 * can force the browser to SEND cookies but can neither read them nor set a
 * custom header — so the pair can't match.
 */
import crypto from "crypto";
import { config, safeEqual } from "../config.js";
import { bearerToken } from "./tokens.js";
import { parseCookies } from "./cookies.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Fresh random CSRF token (issued on login and by GET /api/auth/csrf). */
export function issueCsrfToken() {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * True when this request MUST be rejected as a CSRF violation:
 * cookie-authenticated write without a matching CSRF header.
 */
export function csrfViolation(req) {
  if (SAFE_METHODS.has(req.method)) return false;
  if (bearerToken(req)) return false; // Bearer mode: header cannot be forged cross-origin
  const cookies = parseCookies(req);
  if (!cookies[config.session.cookieName]) return false; // not cookie-authenticated
  const cookieValue = cookies[config.session.csrfCookieName] || "";
  const headerValue = req.headers[config.session.csrfHeaderName];
  return !(cookieValue && typeof headerValue === "string" && safeEqual(headerValue, cookieValue));
}
