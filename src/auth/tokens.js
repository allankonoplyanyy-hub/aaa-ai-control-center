/**
 * Stateless signed session tokens (compact JWT-like, no external deps).
 * Format: base64url(header).base64url(payload).base64url(HMAC-SHA256).
 * Signed with SESSION_SECRET (falls back to JWT_SECRET, then WEBHOOK_SECRET).
 * Verified by signature + expiry only — no DB lookup, so it stays fast and sync.
 */
import crypto from "crypto";
import { config } from "../config.js";
import { sessionCookieToken } from "./cookies.js";

// Default TTL follows SESSION_TTL_SEC so the Bearer token and the session
// cookie expire together (12h unless overridden).
const DEFAULT_TTL_SEC = config.session?.ttlSec || 12 * 60 * 60;

function signingKey() {
  return config.sessionSecret || config.jwtSecret || config.webhookSecret ||
    process.env.SESSION_SECRET || process.env.JWT_SECRET || process.env.WEBHOOK_SECRET || "";
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

function hmac(data) {
  return b64url(crypto.createHmac("sha256", signingKey()).update(data).digest());
}

/** Sign { sub, email, role }. Returns null if no signing key is configured. */
export function signToken(payload, ttlSec = DEFAULT_TTL_SEC) {
  if (!signingKey()) return null;
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "AAA" }));
  const body = b64url(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSec }));
  return `${header}.${body}.${hmac(`${header}.${body}`)}`;
}

/** Verify signature + expiry. Returns the payload, or null if invalid/expired. */
export function verifyToken(token) {
  if (!signingKey() || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = hmac(`${header}.${body}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(fromB64url(body).toString("utf8"));
  } catch {
    return null;
  }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/** Extract the Bearer token from an Authorization header, if present. */
export function bearerToken(req) {
  const h = req.headers?.authorization || "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

/**
 * The session token carried by the request: Authorization Bearer first (the
 * panel/automation mode), else the HttpOnly session cookie (browser mode).
 */
export function tokenFromRequest(req) {
  return bearerToken(req) || sessionCookieToken(req);
}
