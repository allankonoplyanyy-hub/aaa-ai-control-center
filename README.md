# AAA AI Control Center

Open-source multi-tenant AI automation platform for small businesses, agencies, and local service companies.

AAA AI Control Center helps teams build AI-powered customer communication systems: AI managers, lead qualification, knowledge bases, CRM routing, Telegram/Instagram/WhatsApp-style integrations, usage limits, observability, and production-ready admin tooling.

> Status: active pre-release. The project is usable for local development and pilot deployments, but production deployments still require careful configuration of secrets, HTTPS, backups, and provider credentials.

## Why this exists

Many small and medium-sized businesses need AI automation, but enterprise platforms are expensive and generic chatbot builders often do not provide the control required for real operations.

AAA AI Control Center is designed as reusable infrastructure for "digital employees": AI assistants that can answer customers, qualify leads, collect contact details, route conversations to managers, and integrate with CRM systems.

The project is especially focused on practical use cases for agencies, freelancers, schools, clinics, beauty salons, real estate teams, e-commerce stores, and service companies.

## Features

- Multi-tenant company architecture
- Role-based access control for owner, admin, operator, and viewer roles
- Company-scoped AI prompts and knowledge bases
- Telegram webhook support
- Instagram/WhatsApp-style webhook adapters
- Website widget endpoint
- Lead collection and lead scoring
- CRM routing patterns, including Bitrix24-style integrations
- Usage limits, quotas, and queue protection
- Observability: metrics, alerts, worker health, queue status
- Data safety: export, soft delete, tenant lifecycle, backup docs
- Security hardening: CSRF, HttpOnly cookies, webhook verification, CSP/security headers, password reset, email verification hooks, captcha abstraction
- Local development mode without external AI keys
- Postgres-ready repository layer and local Docker Compose

## Architecture

```text
Customer channel
  -> Webhook / Widget
  -> Tenant resolution
  -> Deduplication + queue
  -> AI manager + company knowledge base
  -> Lead scoring + CRM routing
  -> Channel reply / manager notification
  -> Metrics, events, audit logs
```

## Project structure

```text
src/              Backend, auth, API routes, worker, queue, services
public/           Control Center UI and website/widget assets
docs/             Setup, production, security, integration and operations docs
deploy/           Example deployment assets
tools/            Migration, backup, load-test and utility scripts
test/             Unit and multi-tenant tests
test-payloads/    Example webhook payloads
knowledge/        Demo company knowledge files
prompts/          AI manager prompt templates
```

## Quick start

```bash
npm install
cp .env.example .env
npm run check
npm test
npm run smoke
npm start
```

Open:

```text
http://localhost:4300/
```

The project can run in demo mode without provider credentials. For real channels and AI responses, configure `.env` and company settings in the admin panel.

## Environment

Start from `.env.example`. Never commit `.env`.

Important values to configure for production:

```env
NODE_ENV=production
PUBLIC_BASE_URL=https://your-domain.com
DATABASE_URL=postgres://CHANGE_ME
STORAGE_MODE=postgres
QUEUE_MODE=postgres
SECRETS_ENCRYPTION_KEY=CHANGE_ME_32_BYTES_OR_MORE
WEBHOOK_SECRET=CHANGE_ME
REQUIRE_WEBHOOK_SIGNATURE=true
OPENAI_API_KEY=CHANGE_ME
```

See:

- `docs/ENV_SECURITY.md`
- `docs/SECURITY_HARDENING.md`
- `docs/PRODUCTION_CHECKLIST.md`
- `docs/DOMAIN_HTTPS_SETUP.md`
- `docs/POSTGRES_BACKUP.md`

## Tests

```bash
npm run check
npm test
npm run smoke
```

A 100-company local load-test utility is included:

```bash
npm run load:100
```

## Security

This repository intentionally does not include real secrets, tokens, customer data, leads, conversations, backups, or local runtime files.

If you discover a security issue, please read `SECURITY.md` before disclosing it publicly.

## Roadmap

- 2FA/TOTP for owner/admin accounts
- Redis-backed distributed rate limits for multi-instance deployments
- More provider-specific channel integrations
- Admin UI improvements for integration health and dead-letter requeue
- More example business templates and prompt packs
- Deployment recipes for common VPS providers

## License

MIT License. See `LICENSE`.
