# Auth setup (operator login)

A minimal, dependency-free auth MVP. Operators log in with **email + password**;
the API accepts a signed **session token**. The old single **admin secret** stays as
an **emergency / automation fallback**.

## How it works

- **Passwords**: hashed with Node's built-in **scrypt** (`scrypt$<salt>$<hash>`).
  Plaintext is never stored.
- **Tokens**: compact JWT-like, **HMAC-SHA256** signed with `SESSION_SECRET`
  (falls back to `JWT_SECRET`, then `WEBHOOK_SECRET`). Stateless — verified by
  signature + 12h expiry, no DB lookup. Tokens are never logged.
- **Guard**: `isAdminRequest` accepts **either** a valid token **or** the admin secret.
  So existing automation using `x-aaa-secret` keeps working while operators use login.
- **Access gate**: the panel is hidden behind a full-screen login gate until you log in
  (or enter the emergency secret). `aria-hidden` + blur keep the locked app inert.
- **No dev bypass**: the old `x-aaa-dev-admin: true` header bypass has been **removed**
  server-side. If `WEBHOOK_SECRET` is unset, admin APIs return **401** — there is no
  silent open mode on non-production hosts.

## Configure (production)

Set a strong signing key (required for tokens) and keep the admin secret for fallback:

```
SESSION_SECRET=<long-random-string>     # or rely on WEBHOOK_SECRET
WEBHOOK_SECRET=<long-random-string>     # emergency/automation fallback
```

> If none of `SESSION_SECRET` / `JWT_SECRET` / `WEBHOOK_SECRET` is set, login returns
> 500 "Auth не настроен" — set at least one.

## Create the first admin

```powershell
node tools/create-admin.mjs owner@yourbrand.kz "StrongPassw0rd" owner
# or via env:
$env:ADMIN_EMAIL="owner@yourbrand.kz"; $env:ADMIN_PASSWORD="StrongPassw0rd"
npm run create:admin
```

- Runs against the configured `STORAGE_MODE`/`DATABASE_URL` (Postgres in production).
- Password min length 8; it is hashed, never printed.
- Roles: `owner | admin | operator | viewer` (default `owner`). Role ordering exists in
  `src/auth/access.js`; per-company RBAC (`userCanAccessCompany`) is wired for the next
  step.

## Log in (panel)

On load the panel shows a **login gate**: enter **email + password → Войти**. The token
is stored in `localStorage` and sent as `Authorization: Bearer …`. Once logged in, a
user chip + **Выйти** button appear in the **top bar** (and in Настройки → Вход оператора).

- **Session expiry / locked state**: when the token expires (12h) or is invalid, the next
  request returns 401 → the panel clears the stale token and re-shows the gate with
  *"Сессия истекла — войдите снова."*
- **Emergency access**: expand *"Аварийный доступ через WEBHOOK_SECRET"* on the gate and
  enter the secret. Use this only locally or before the first operator account exists.

### Local development
With the bypass removed, the panel needs a way in even in dev:
- run `npm run postgres:local` (it sets `WEBHOOK_SECRET=local-dev-secret` → use the
  emergency field), **or**
- set `WEBHOOK_SECRET` before `npm start`, **or**
- create an operator with `npm run create:admin` and log in.

## API

```
POST /api/auth/login   { email, password }  -> { token, user:{ id, email, role } }
POST /api/auth/logout                        -> { ok: true }   (stateless; client drops token)
GET  /api/auth/me       (Bearer token)       -> { user } | 401
```
Login is IP rate-limited. Unknown email and wrong password return the **same** 401
(no user enumeration).

## Security notes & current limits (be honest)

- ✅ Passwords hashed (scrypt), tokens signed + expiring, tokens/keys not logged,
  admin secret is now a fallback rather than the only door.
- ⚠️ **MVP scope**: no refresh tokens, no token revocation list (logout is client-side;
  a leaked token is valid until expiry — keep TTL modest), no password-reset flow,
  no rate-limit lockout beyond the global IP limiter, no 2FA.
- ⚠️ Per-company **role enforcement** is not yet applied on every endpoint — any
  logged-in operator currently has admin-level panel access (same as the secret did).
  Tightening to per-company RBAC is the documented next step.
- ⚠️ The session token and the emergency secret live in **`localStorage`** (readable by
  any script on the page → XSS-exposable). Acceptable for this internal MVP; for full
  production move the token to an **HttpOnly cookie** and add CSRF protection.
- Rotate `SESSION_SECRET` to invalidate all existing tokens.

## Remaining before production-grade auth

- HttpOnly cookie + CSRF instead of `localStorage` Bearer token.
- Token revocation / short-lived access + refresh tokens.
- Per-company RBAC enforced on every company/admin endpoint.
- Password reset, login lockout/throttling per account, optional 2FA.
- HTTPS required (already tracked in the production checklist).
