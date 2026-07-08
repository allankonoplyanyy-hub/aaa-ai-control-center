/**
 * Minimal cookie utilities (no deps) for the browser session mode.
 *
 * Session cookie: HttpOnly (JS cannot read the token), SameSite=Lax, Path=/,
 * Max-Age = token TTL, Secure in production (COOKIE_SECURE overridable).
 * CSRF cookie: NOT HttpOnly on purpose — the double-submit pattern requires the
 * panel JS to read it and echo the value in the CSRF header on write requests.
 */
import { config } from "../config.js";

/** Parse the request Cookie header into { name: value }. Never throws. */
export function parseCookies(req) {
  const header = req?.headers?.cookie;
  const out = {};
  if (typeof header !== "string" || !header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/** Serialize one Set-Cookie header value. */
export function serializeCookie(name, value, { maxAge, httpOnly = true, sameSite = "Lax", path = "/", secure = config.session.cookieSecure } = {}) {
  const parts = [`${name}=${encodeURIComponent(String(value ?? ""))}`];
  parts.push(`Path=${path}`);
  if (Number.isFinite(maxAge)) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAge))}`);
  parts.push(`SameSite=${sameSite}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Set-Cookie value for a fresh session token (HttpOnly). */
export function sessionCookie(token) {
  return serializeCookie(config.session.cookieName, token, { maxAge: config.session.ttlSec, httpOnly: true });
}

/** Set-Cookie value for the CSRF token (readable by the panel JS). */
export function csrfCookie(value) {
  return serializeCookie(config.session.csrfCookieName, value, { maxAge: config.session.ttlSec, httpOnly: false });
}

/** Expired Set-Cookie values that clear the session + CSRF cookies. */
export function clearAuthCookies() {
  return [
    serializeCookie(config.session.cookieName, "", { maxAge: 0, httpOnly: true }),
    serializeCookie(config.session.csrfCookieName, "", { maxAge: 0, httpOnly: false })
  ];
}

/** The session token carried by the request cookie, or "". */
export function sessionCookieToken(req) {
  return parseCookies(req)[config.session.cookieName] || "";
}
