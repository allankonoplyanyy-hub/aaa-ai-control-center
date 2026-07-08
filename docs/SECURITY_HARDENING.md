# Security hardening

Production-grade hardening layered on top of the existing auth (email/password,
HttpOnly cookie + CSRF, RBAC, owner CEO Panel). Everything degrades safely in dev
and is off/optional unless configured. Env reference: [ENV_SECURITY.md](ENV_SECURITY.md).

## 1. Security headers + CSP

Applied to **every** response (JSON and static HTML) in `src/utils/securityHeaders.js`,
wired at the top of the request pipeline in `src/server.js`:

- `Content-Security-Policy` — `default-src 'self'`, `object-src 'none'`,
  `base-uri 'self'`, `form-action 'self'`, `img-src 'self' data:`,
  `connect-src 'self'`, `script-src`/`style-src 'self' 'unsafe-inline'`.
- `Referrer-Policy: no-referrer`, `Permissions-Policy` (camera/mic/geo/payment off),
  `Cross-Origin-Opener-Policy: same-origin`, `X-Content-Type-Options: nosniff`.
- **Production only:** `frame-ancestors 'self'` + `X-Frame-Options: SAMEORIGIN`
  (clickjacking) and `Strict-Transport-Security` (HSTS). Left open in dev so local
  tooling / preview iframes are not blocked.

**Why `'unsafe-inline'`?** The panel and marketing pages use inline `<script>`/`<style>`.
A nonce-based policy would break them. `default-src`/`connect-src`/`object-src`/
`base-uri`/`form-action 'self'` still block the primary injection + exfiltration
vectors. Tightening to per-request nonces is a documented follow-up.

Toggle with `CSP_ENABLED`, `HSTS_ENABLED`, `HSTS_MAX_AGE`.

## 2. Email verification

- New registrations create an **unverified** operator and send a verification email
  (`POST /api/auth/register`). Owner-seeded account is created pre-verified.
- `POST /api/auth/verify-email { token }` marks the email verified (single-use token).
- `POST /api/auth/resend-verification { email }` re-sends (always 200, anti-enumeration).
- **Login gate:** enforced only when `EMAIL_VERIFICATION_REQUIRED=true` (production).
  The **owner role is always exempt** (recovery-safe). In dev/test the gate is off and
  registration keeps its auto-login first-run.
- Frontend: verification link `…/?verify=<token>` is consumed on load; register shows a
  "confirm your email" notice when verification is required.

## 3. Password reset

- `POST /api/auth/forgot { email }` — always returns 200 (anti-enumeration); if the
  user exists, a reset email is sent. Rate-limited (5 / 15 min / IP+email).
- `POST /api/auth/reset { token, newPassword }` — consumes the token, sets the new
  password and bumps `token_version` (all old sessions end). Single-use, expiring.
- Frontend: "Забыли пароль?" on the login gate + a reset form that auto-opens from
  `…/?reset=<token>`.

## 4. Tokens (verify + reset)

`auth_tokens` table / `authTokens` memory store. Only the **SHA-256 hash** of the
token is stored — the raw token lives only in the email/link. Tokens **expire**
(`EMAIL_TOKEN_TTL_MIN`) and are **single-use** (`consumeAuthToken` marks `used_at`).
Issuing a new token of a type invalidates outstanding ones.

> Dev/test convenience: outside production, `/forgot`, `/register`, `/resend-verification`
> return the raw token (`devToken`/`devVerifyToken`) so flows can be completed without a
> mailbox. **Never returned in production.**

## 5. Captcha (registration)

Provider abstraction in `src/services/captcha.js`: `none` (dev, skip),
`turnstile` (Cloudflare), `hcaptcha`. Verified server-side against the provider using
`CAPTCHA_SECRET`. Not configured ⇒ skipped, **unless** `CAPTCHA_REQUIRED=true` in
production, where it fails closed. Register accepts `captchaToken` in the body.

## 6. Mailer

`src/services/mailer.js` — adapters chosen automatically: `resend` (HTTP API, no npm
dep) when `RESEND_API_KEY` is set, else `console` (dev/test: logs only, never sends).
`SMTP_URL` is recognized but needs a transport lib (nodemailer) that is intentionally
not a dependency yet. Auth flows never 500 on mail failure (best-effort + logged).

## 7. 2FA / TOTP — staged (DB-ready)

The schema already carries `users.totp_secret` + `users.totp_enabled` and the repos
expose them, so the next phase (TOTP enable/verify + login challenge + owner recovery
codes) is additive. Not yet wired into login.

## 8. Audit events

`auth.register`, `auth.email_verified`, `auth.password_reset_requested`,
`auth.password_reset_completed`, `auth.login_unverified` (+ existing login/logout).
2FA events land with the 2FA phase.

## Manual setup for production

1. Buy domain, put behind Cloudflare, issue HTTPS; set `PUBLIC_BASE_URL`/`APP_BASE_URL`.
2. Set `NODE_ENV=production` (turns on HSTS + clickjacking headers).
3. Email transport: set `RESEND_API_KEY` (or wire SMTP), set `MAIL_FROM`, then
   `EMAIL_VERIFICATION_REQUIRED=true`.
4. Captcha: set `CAPTCHA_PROVIDER` + `CAPTCHA_SECRET` (+ `CAPTCHA_SITE_KEY` for the
   widget), optionally `CAPTCHA_REQUIRED=true`.
5. Run the schema migration (`npm run migrate`) so `email_verified`, `totp_*` and
   `auth_tokens` exist in Postgres.
6. Verify: `npm run check && npm test && npm run smoke`.
