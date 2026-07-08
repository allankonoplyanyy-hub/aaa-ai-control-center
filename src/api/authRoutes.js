/**
 * Operator auth routes (/api/auth/*): login, logout, me, password change.
 * Moved verbatim from v2Routes.js (Phase 2 router cleanup) вЂ” same URLs, same
 * response shapes. Stateless signed token; the emergency admin secret remains
 * a separate fallback handled by auth/access.js.
 */
import crypto from "crypto";
import { config } from "../config.js";
import { getRepo } from "../repositories/index.js";
import { resolveUser } from "../auth/access.js";
import { signToken } from "../auth/tokens.js";
import { verifyPassword, hashPassword } from "../auth/password.js";
import { sendJson, readRawBody, parseJson } from "../utils/http.js";
import { createFixedWindowRateLimiter } from "../utils/rate-limit.js";
import { clientIp } from "../utils/security.js";
import { sessionCookie, csrfCookie, clearAuthCookies } from "../auth/cookies.js";
import { issueCsrfToken } from "../auth/csrf.js";
import { audit } from "./routeHelpers.js";
import { sendMail } from "../services/mailer.js";
import { verifyCaptcha } from "../services/captcha.js";

// Anti-enumeration: verified against when the login email is unknown, so a
// failed login costs one scrypt either way (no timing side channel).
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(16).toString("hex"));
const loginRateLimit = createFixedWindowRateLimiter({
  windowMs: config.auth.loginWindowMs,
  max: config.auth.loginMax,
  prefix: "auth-login"
});
// Reset / resend-verification are cheap to abuse for spam+enumeration — throttle hard.
const resetRateLimit = createFixedWindowRateLimiter({ windowMs: 15 * 60 * 1000, max: 5, prefix: "auth-reset" });

// ---- Hashed, single-use, expiring token helpers (verify email / password reset) ----
const sha256 = (raw) => crypto.createHash("sha256").update(String(raw)).digest("hex");
const newRawToken = () => crypto.randomBytes(32).toString("base64url");
const tokenExpiry = () => new Date(Date.now() + config.email.tokenTtlMinutes * 60 * 1000);
// The raw token is returned to callers ONLY outside production, so tests and dev
// can complete the flow without reading email. Never leaked in production.
const devToken = (raw) => (config.env === "production" ? undefined : raw);

async function issueEmailToken(repo, user, type) {
  await repo.invalidateAuthTokens(user.id, type); // one live token per type
  const raw = newRawToken();
  await repo.createAuthToken({ userId: user.id, type, tokenHash: sha256(raw), expiresAt: tokenExpiry() });
  return raw;
}
async function sendVerifyEmail(user, raw) {
  const link = `${config.appBaseUrl}/?verify=${encodeURIComponent(raw)}`;
  await sendMail({ to: user.email, subject: "Подтвердите email — AAA AI", text: `Здравствуйте!\n\nПодтвердите email для доступа к AAA AI Control Center:\n${link}\n\nСсылка действует ${config.email.tokenTtlMinutes} мин.` });
}
async function sendResetEmail(user, raw) {
  const link = `${config.appBaseUrl}/?reset=${encodeURIComponent(raw)}`;
  await sendMail({ to: user.email, subject: "Сброс пароля — AAA AI", text: `Запрошен сброс пароля для ${user.email}.\n\nЗадать новый пароль:\n${link}\n\nСсылка действует ${config.email.tokenTtlMinutes} мин. Если вы не запрашивали сброс — просто проигнорируйте это письмо.` });
}

/** Handles /api/auth/*. Always sends a response (the /api/auth prefix is ours). */
export async function handleAuthRoutes(req, res, { pathname, method }) {
  const repo = getRepo();
  if (method === "POST" && pathname === "/api/auth/login") {
    const body = parseJson(await readRawBody(req));
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const loginKey = `${clientIp(req)}:${email || "unknown"}`;
    const loginLimit = loginRateLimit.check(loginKey);
    if (!loginLimit.allowed) {
      await audit(req, { action: "auth.login_rate_limited", entityType: "user", entityId: null, actorUserId: null, metadata: { email, limit: loginLimit.limit } });
      return sendJson(res, 429, { error: "РЎР»РёС€РєРѕРј РјРЅРѕРіРѕ РїРѕРїС‹С‚РѕРє РІС…РѕРґР°. РџРѕРїСЂРѕР±СѓР№С‚Рµ РїРѕР·Р¶Рµ." }, { "retry-after": String(Math.ceil(loginLimit.resetMs / 1000)) });
    }
    const user = email ? await repo.getUserByEmail(email) : null;
    // Same response for unknown user, disabled user and bad password (no enumeration).
    // ALWAYS run one scrypt verification (dummy hash when the user is unknown), so
    // response timing does not reveal whether the email exists.
    const passwordOk = verifyPassword(password, user?.passwordHash || DUMMY_PASSWORD_HASH);
    if (!user || user.status !== "active" || !passwordOk) {
      await audit(req, { action: "auth.login_failed", entityType: "user", entityId: user?.id || null, actorUserId: user?.id || null, metadata: { email } });
      return sendJson(res, 401, { error: "РќРµРІРµСЂРЅС‹Р№ email РёР»Рё РїР°СЂРѕР»СЊ" });
    }
    // Email verification gate — enforced only when configured (prod), and never
    // for owner (recovery-safe: the platform owner can always log in).
    if (config.email.verificationRequired && user.emailVerified === false && user.role !== "owner") {
      await audit(req, { action: "auth.login_unverified", entityType: "user", entityId: user.id, actorUserId: user.id, metadata: { email } });
      return sendJson(res, 403, { error: "Подтвердите email перед входом", needsVerification: true });
    }
    const token = signToken({ sub: user.id, email: user.email, role: user.role, tv: user.tokenVersion || 0 });
    if (!token) return sendJson(res, 500, { error: "Auth РЅРµ РЅР°СЃС‚СЂРѕРµРЅ: Р·Р°РґР°Р№С‚Рµ SESSION_SECRET РёР»Рё WEBHOOK_SECRET" });
    await repo.recordLogin(user.id);
    await audit(req, { action: "auth.login", entityType: "user", entityId: user.id, actorUserId: user.id, metadata: { email: user.email, role: user.role } });
    // Browser mode: the SAME token also travels as an HttpOnly session cookie, and
    // a CSRF token (double-submit) is issued for cookie-auth write requests. The
    // JSON shape stays backward-compatible вЂ” `token`/`user` unchanged, new fields
    // are additive; the current Bearer-based panel keeps working as before.
    const csrfToken = issueCsrfToken();
    return sendJson(
      res,
      200,
      {
        token,
        user: { id: user.id, email: user.email, role: user.role },
        csrfToken,
        csrfHeader: config.session.csrfHeaderName
      },
      { "set-cookie": [sessionCookie(token), csrfCookie(csrfToken)] }
    );
  }
  if (method === "POST" && pathname === "/api/auth/register") {
    const body = parseJson(await readRawBody(req));
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 422, { error: "Введите корректный email" });
    if (password.length < 8) return sendJson(res, 422, { error: "Пароль должен быть не короче 8 символов" });
    // Bot protection — skipped in dev when no provider is configured (see services/captcha.js).
    const captcha = await verifyCaptcha(body.captchaToken, clientIp(req));
    if (!captcha.ok) return sendJson(res, 400, { error: "Проверка captcha не пройдена", reason: captcha.reason });
    if (await repo.getUserByEmail(email)) return sendJson(res, 409, { error: "Пользователь с таким email уже существует" });
    let user;
    try {
      user = await repo.createUser({ email, passwordHash: hashPassword(password), role: "operator", status: "active", emailVerified: false });
    } catch (e) {
      if (e?.statusCode === 409) return sendJson(res, 409, { error: "Пользователь с таким email уже существует" });
      throw e;
    }
    await audit(req, { action: "auth.register", entityType: "user", entityId: user.id, actorUserId: user.id, metadata: { email: user.email, role: user.role } });
    // Best-effort verification email (console adapter in dev/test — never blocks registration).
    let verifyRaw = null;
    try { verifyRaw = await issueEmailToken(repo, user, "verify_email"); await sendVerifyEmail(user, verifyRaw); } catch { /* email is best-effort */ }

    // When verification is required (prod), the account is pending — do NOT auto-login.
    if (config.email.verificationRequired) {
      return sendJson(res, 201, { ok: true, needsVerification: true, needsAccess: true, devVerifyToken: devToken(verifyRaw) });
    }
    // Dev default: keep the smooth auto-login first-run (backward compatible).
    const token = signToken({ sub: user.id, email: user.email, role: user.role, tv: user.tokenVersion || 0 });
    if (!token) return sendJson(res, 500, { error: "Auth не настроен: задайте SESSION_SECRET или WEBHOOK_SECRET" });
    await repo.recordLogin(user.id);
    const csrfToken = issueCsrfToken();
    return sendJson(
      res,
      201,
      {
        token,
        user: { id: user.id, email: user.email, role: user.role },
        csrfToken,
        csrfHeader: config.session.csrfHeaderName,
        needsAccess: true,
        needsVerification: true,
        devVerifyToken: devToken(verifyRaw)
      },
      { "set-cookie": [sessionCookie(token), csrfCookie(csrfToken)] }
    );
  }
  if (method === "GET" && pathname === "/api/auth/csrf") {
    // Refresh point for the double-submit pair (e.g. after the panel reloads).
    const csrfToken = issueCsrfToken();
    return sendJson(
      res,
      200,
      { csrfToken, csrfHeader: config.session.csrfHeaderName },
      { "set-cookie": [csrfCookie(csrfToken)] }
    );
  }
  if (method === "POST" && pathname === "/api/auth/logout") {
    // Real "logout everywhere": bump token_version so this user's tokens stop working.
    const u = await resolveUser(req, repo);
    if (u) {
      await repo.bumpTokenVersion(u.id);
      await audit(req, { action: "auth.logout", entityType: "user", entityId: u.id, actorUserId: u.id });
    }
    // Always clear the browser cookies, even if the token was already invalid.
    return sendJson(res, 200, { ok: true }, { "set-cookie": clearAuthCookies() });
  }
  if (method === "GET" && pathname === "/api/auth/me") {
    const u = await resolveUser(req, repo);
    return u ? sendJson(res, 200, { user: u }) : sendJson(res, 401, { error: "Unauthorized" });
  }
  if (method === "POST" && pathname === "/api/auth/password") {
    const u = await resolveUser(req, repo);
    if (!u) return sendJson(res, 401, { error: "Unauthorized" });
    const body = parseJson(await readRawBody(req));
    const current = String(body.currentPassword || "");
    const next = String(body.newPassword || "");
    if (next.length < 8) return sendJson(res, 422, { error: "РќРѕРІС‹Р№ РїР°СЂРѕР»СЊ РґРѕР»Р¶РµРЅ Р±С‹С‚СЊ РЅРµ РєРѕСЂРѕС‡Рµ 8 СЃРёРјРІРѕР»РѕРІ" });
    const full = await repo.getUserByEmail(u.email);
    if (!full || !verifyPassword(current, full.passwordHash)) return sendJson(res, 401, { error: "РўРµРєСѓС‰РёР№ РїР°СЂРѕР»СЊ РЅРµРІРµСЂРЅС‹Р№" });
    await repo.setUserPassword(u.id, hashPassword(next)); // token_version++ invalidates old tokens
    await audit(req, { action: "user.password_changed", entityType: "user", entityId: u.id, actorUserId: u.id });
    return sendJson(res, 200, { ok: true, reLogin: true });
  }

  // POST /api/auth/forgot { email } — request a password-reset link. Always 200
  // (anti-enumeration). devToken is returned only outside production.
  if (method === "POST" && pathname === "/api/auth/forgot") {
    const body = parseJson(await readRawBody(req));
    const email = String(body.email || "").trim().toLowerCase();
    if (!resetRateLimit.check(`${clientIp(req)}:forgot:${email || "unknown"}`).allowed) {
      return sendJson(res, 429, { error: "Слишком много запросов. Попробуйте позже." });
    }
    const user = email ? await repo.getUserByEmail(email) : null;
    let dt;
    if (user && user.status === "active") {
      const raw = await issueEmailToken(repo, user, "password_reset");
      await sendResetEmail(user, raw);
      await audit(req, { action: "auth.password_reset_requested", entityType: "user", entityId: user.id, actorUserId: user.id, metadata: { email } });
      dt = devToken(raw);
    }
    return sendJson(res, 200, { ok: true, devToken: dt });
  }

  // POST /api/auth/reset { token, newPassword } — complete a password reset.
  if (method === "POST" && pathname === "/api/auth/reset") {
    const body = parseJson(await readRawBody(req));
    const raw = String(body.token || "");
    const next = String(body.newPassword || "");
    if (next.length < 8) return sendJson(res, 422, { error: "Пароль должен быть не короче 8 символов" });
    const t = raw ? await repo.consumeAuthToken("password_reset", sha256(raw)) : null;
    if (!t) return sendJson(res, 400, { error: "Ссылка недействительна или истекла" });
    await repo.setUserPassword(t.userId, hashPassword(next)); // token_version++ ends old sessions
    await repo.invalidateAuthTokens(t.userId, "password_reset");
    await audit(req, { action: "auth.password_reset_completed", entityType: "user", entityId: t.userId, actorUserId: t.userId });
    return sendJson(res, 200, { ok: true, reLogin: true });
  }

  // POST /api/auth/verify-email { token } — confirm an email address.
  if (method === "POST" && pathname === "/api/auth/verify-email") {
    const body = parseJson(await readRawBody(req));
    const raw = String(body.token || "");
    const t = raw ? await repo.consumeAuthToken("verify_email", sha256(raw)) : null;
    if (!t) return sendJson(res, 400, { error: "Ссылка недействительна или истекла" });
    await repo.setEmailVerified(t.userId, true);
    await audit(req, { action: "auth.email_verified", entityType: "user", entityId: t.userId, actorUserId: t.userId });
    return sendJson(res, 200, { ok: true });
  }

  // POST /api/auth/resend-verification { email } — always 200 (anti-enumeration).
  if (method === "POST" && pathname === "/api/auth/resend-verification") {
    const body = parseJson(await readRawBody(req));
    const email = String(body.email || "").trim().toLowerCase();
    if (!resetRateLimit.check(`${clientIp(req)}:resend:${email || "unknown"}`).allowed) {
      return sendJson(res, 429, { error: "Слишком много запросов. Попробуйте позже." });
    }
    const user = email ? await repo.getUserByEmail(email) : null;
    let dt;
    if (user && user.status === "active" && user.emailVerified === false) {
      const raw = await issueEmailToken(repo, user, "verify_email");
      await sendVerifyEmail(user, raw);
      dt = devToken(raw);
    }
    return sendJson(res, 200, { ok: true, devToken: dt });
  }

  return sendJson(res, 404, { error: "Not found" });
}

