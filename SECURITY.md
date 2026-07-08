# Security Policy

AAA AI Control Center is an early-stage open-source project for AI business automation.

## Supported versions

The `main` branch is the active development branch. Security fixes are applied there first.

## Reporting a vulnerability

Please do not open a public GitHub issue for sensitive security reports.

Instead, contact the maintainers privately by email or through the repository owner profile. Include:

- affected version or commit;
- steps to reproduce;
- impact assessment;
- whether secrets, customer data, or tenant isolation may be affected;
- suggested fix, if available.

## Security model

The project includes:

- HttpOnly session cookies;
- CSRF protection for browser writes;
- role-based access control;
- company-scoped access checks;
- write-only secret handling;
- webhook signature verification hooks;
- security headers and CSP;
- password reset and email verification token storage;
- rate limits, quotas, and queue pressure checks;
- redaction of tokens in logs;
- audit events for sensitive actions.

## Production checklist

Before deploying publicly, configure:

- HTTPS and a real domain;
- strong `SECRETS_ENCRYPTION_KEY`;
- `REQUIRE_WEBHOOK_SIGNATURE=true`;
- Postgres storage;
- backups and restore testing;
- real email transport for verification/reset;
- captcha provider for registration;
- provider tokens through protected settings only.

Never commit `.env`, provider tokens, customer data, backups, runtime data, or logs.
