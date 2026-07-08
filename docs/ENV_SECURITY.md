# Security env variables

All new hardening knobs. Full template in [.env.example](../.env.example); behavior in
[SECURITY_HARDENING.md](SECURITY_HARDENING.md). Defaults are safe: nothing sends real
email, captcha is skipped, and clickjacking/HSTS only bite in production.

## Security headers / CSP

| Var | Default | Notes |
|---|---|---|
| `CSP_ENABLED` | `true` | Content-Security-Policy on all responses. |
| `HSTS_ENABLED` | `true` (prod only) | `Strict-Transport-Security`; only emitted when `NODE_ENV=production`. |
| `HSTS_MAX_AGE` | `31536000` | HSTS max-age seconds. |

Clickjacking headers (`frame-ancestors 'self'`, `X-Frame-Options: SAMEORIGIN`) are
emitted only in production — no var, tied to `NODE_ENV`.

## Email (verification + reset)

| Var | Default | Notes |
|---|---|---|
| `MAIL_FROM` | `AAA AI <no-reply@aaa-ai.local>` | From address. |
| `RESEND_API_KEY` | empty | Resend HTTP API adapter (no npm dep). Preferred. |
| `SMTP_URL` | empty | Recognized; needs a transport lib (nodemailer) — falls back to console for now. |
| `EMAIL_VERIFICATION_REQUIRED` | `false` | Require verified email to log in (owner exempt). Keep `false` until email transport is live. |
| `EMAIL_TOKEN_TTL_MIN` | `60` | Verify + reset link lifetime (minutes). |

No transport configured ⇒ **console adapter**: messages are logged, never sent.
Outside production the raw token is returned by `/forgot` etc. as `devToken` for testing.

## Captcha

| Var | Default | Notes |
|---|---|---|
| `CAPTCHA_PROVIDER` | `none` | `none` \| `turnstile` \| `hcaptcha`. |
| `CAPTCHA_SECRET` | empty | Server-side verify secret. |
| `CAPTCHA_SITE_KEY` | empty | Public site key for the frontend widget. |
| `CAPTCHA_REQUIRED` | `false` | Fail registration closed in production if provider/secret missing. |

## Related (already present)

`SESSION_SECRET` / `JWT_SECRET` / `WEBHOOK_SECRET` (token signing + emergency admin),
`SECRETS_ENCRYPTION_KEY` (company secrets at rest), `COOKIE_SECURE`, `REQUIRE_WEBHOOK_SIGNATURE`,
`TRUST_PROXY`, `AUTH_LOGIN_MAX` / `AUTH_LOGIN_WINDOW_MS`. See [AUTH_SETUP.md](AUTH_SETUP.md).

## Production checklist

- [ ] `NODE_ENV=production` (enables HSTS + clickjacking headers).
- [ ] HTTPS `PUBLIC_BASE_URL` / `APP_BASE_URL`.
- [ ] `RESEND_API_KEY` (or SMTP) + `MAIL_FROM`, then `EMAIL_VERIFICATION_REQUIRED=true`.
- [ ] `CAPTCHA_PROVIDER` + `CAPTCHA_SECRET` (+ `CAPTCHA_SITE_KEY`), optional `CAPTCHA_REQUIRED=true`.
- [ ] `SESSION_SECRET` + `SECRETS_ENCRYPTION_KEY` set to strong random values.
- [ ] `npm run migrate` (adds `email_verified`, `totp_*`, `auth_tokens`).
- [ ] `npm run check && npm test && npm run smoke` green.
