# DDoS and Abuse Hardening for AAA AI

Цель: подготовить AAA AI Control Center к публичному домену, реальным webhook'ам и пилотам с клиентами. Важно: приложение не должно принимать на себя DDoS напрямую. Основная защита должна стоять перед backend.

## Главный принцип

Правильная схема:

```text
Internet
  -> Cloudflare / WAF / bot protection
  -> HTTPS reverse proxy
  -> AAA AI web server
  -> Postgres queue
  -> worker
  -> providers: OpenAI / Telegram / Meta / CRM
```

Если открыть Node.js backend напрямую в интернет без Cloudflare/WAF, сильная DDoS-атака всё равно может положить сервер до того, как приложение успеет применить rate limit.

## Что уже есть в проекте

- Global IP fixed-window rate limit: `RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_MAX`.
- Per-company inbound/widget/outbound limits.
- Per-company AI budget quotas.
- Queue pressure protection before enqueue.
- Fast webhook ACK + async processing.
- Max body size: `MAX_BODY_BYTES`.
- Webhook signatures: `REQUIRE_WEBHOOK_SIGNATURE`.
- Telegram secret token verification.
- Meta `X-Hub-Signature-256` verification.
- CSRF for browser admin writes.
- HttpOnly cookie auth.
- RBAC.
- Redaction of secrets in logs.
- Metrics, health, alerts, queue/dead-letter visibility.

## What must be enabled before a public pilot

Recommended env for real public domain:

```env
NODE_ENV=production
PUBLIC_BASE_URL=https://api.your-domain.kz
APP_BASE_URL=https://api.your-domain.kz

STORAGE_MODE=postgres
QUEUE_MODE=postgres
DATABASE_URL=postgres://...

REQUIRE_WEBHOOK_SIGNATURE=1
RATE_LIMIT_ENABLED=true
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=120
MAX_BODY_BYTES=262144
TRUST_PROXY=true

SESSION_SECRET=CHANGE_ME_LONG_RANDOM
JWT_SECRET=CHANGE_ME_LONG_RANDOM
WEBHOOK_SECRET=CHANGE_ME_LONG_RANDOM
WEBHOOK_VERIFY_TOKEN=CHANGE_ME_LONG_RANDOM
SECRETS_ENCRYPTION_KEY=CHANGE_ME_32_BYTE_KEY

WORKER_ENABLED=false
WORKER_CONCURRENCY=5
```

Run worker separately:

```powershell
npm run worker
```

## Cloudflare rules

Minimum recommended:

- Proxy DNS through Cloudflare, not DNS-only.
- SSL/TLS: Full strict.
- Always Use HTTPS.
- WAF enabled.
- Bot Fight Mode or Super Bot Fight Mode if available.
- Rate limit `/api/auth/login`.
- Rate limit `/webhooks/*`.
- Rate limit `/webhooks/*/website`.
- Block countries/ASNs only if a real attack pattern appears.
- Enable Under Attack Mode only during active attack.

Suggested Cloudflare rate limits:

```text
/api/auth/login:
  10 requests / 1 minute / IP -> challenge or block

/webhooks/*/website:
  30 requests / 1 minute / IP -> challenge or block

/webhooks/*/telegram:
  120 requests / 1 minute / IP -> allow, then throttle

/webhooks/*/instagram:
  120 requests / 1 minute / IP -> allow, then throttle

/webhooks/*/whatsapp:
  120 requests / 1 minute / IP -> allow, then throttle
```

For Meta/Telegram webhooks, do not use aggressive browser JS challenges if the provider cannot pass them. Prefer backend signature verification + rate limiting.

## Backend improvements still worth doing

Priority 1:

- Add separate route-level limits, not only one global IP limit.
- Add stricter login limit by email + IP.
- Add slug enumeration protection for unknown company webhook URLs.
- Add `request.setTimeout` / server timeout settings.
- Add per-route body size limits:
  - webhooks: 256 KB
  - widget: 32 KB
  - admin JSON: 1 MB
  - export: no request body
- Add optional allowlist mode for Telegram/Meta provider IP ranges only after careful testing.

Priority 2:

- Move rate-limit state to Redis for multi-instance deployment.
- Add circuit breaker for OpenAI/Meta/CRM provider failures.
- Add adaptive temporary block for abusive IP + route combinations.
- Add alert when one company receives abnormal traffic spike.

Priority 3:

- Put web and worker in separate containers/processes.
- Add nginx/Caddy reverse proxy config.
- Add load balancer.
- Add Redis/BullMQ for queue/rate-limits.
- Add managed WAF alerts.

## What not to promise

Do not promise:

- "DDoS proof".
- "100% uptime".
- "Millions of requests without infrastructure".
- "Backend itself protects from all attacks".

Promise:

- "Layered protection".
- "Cloudflare/WAF in front".
- "Signed webhooks".
- "Per-company quotas".
- "Queue backpressure".
- "Fast ACK and async processing".
- "Monitoring and incident response".

## Quick pre-launch checklist

- [ ] Domain behind Cloudflare proxy.
- [ ] HTTPS works.
- [ ] `REQUIRE_WEBHOOK_SIGNATURE=1`.
- [ ] `MAX_BODY_BYTES` reduced from default 1 MB to 256 KB or less.
- [ ] Postgres mode enabled.
- [ ] Separate worker running.
- [ ] OpenAI balance and AI quota configured.
- [ ] Telegram/Instagram webhook signed and verified.
- [ ] `/api/admin/health` green.
- [ ] `npm run smoke` passes.
- [ ] Backup taken.
- [ ] Test abusive widget spam and verify 429.
- [ ] Test bad webhook signature and verify 401.

## Claude prompt for next hardening pass

```text
Ты — Senior Backend Security Engineer.

Проект: AAA AI Control Center.
Цель: усилить backend против abuse/DDoS-level traffic для публичного домена и 100+ компаний.

Не переписывай архитектуру. Не ломай API. Не трогай frontend без необходимости.

Сначала изучи:
- src/server.js
- src/config.js
- src/utils/rate-limit.js
- src/utils/http.js
- src/api/v2Routes.js
- src/services/companyLimits.js
- src/services/webhookVerify.js
- src/services/metrics.js
- docs/DDOS_SECURITY_HARDENING.md

Задачи:

1. Route-level rate limits
Добавь отдельные лимиты для:
- /api/auth/login
- /webhooks/:slug/website
- /webhooks/:slug/telegram
- /webhooks/:slug/instagram
- /webhooks/:slug/whatsapp
- /api/admin/*

2. Per-route body limits
Добавь возможность читать body с разными maxBytes:
- widget: 32 KB
- provider webhooks: 256 KB
- admin JSON: 1 MB
Не ломай Meta signature verification: raw body должен сохраняться для HMAC.

3. Server timeouts
Настрой разумные server timeouts:
- requestTimeout
- headersTimeout
- keepAliveTimeout
Сделай через config/env.

4. Better abuse telemetry
Добавь события/метрики:
- rate_limit.blocked с route group
- body_limit.exceeded
- webhook.unknown_slug
- abuse.spike_detected, если одна company/route получает слишком много rejected requests.

5. Production config validation
В validateConfig добавь warnings для:
- TRUST_PROXY=false при production за Cloudflare/reverse proxy;
- MAX_BODY_BYTES слишком большой;
- RATE_LIMIT_MAX слишком высокий;
- REQUIRE_WEBHOOK_SIGNATURE=false;
- storage/queue memory in production.

6. Tests
Добавь unit/smoke tests:
- login route limit;
- widget returns 429;
- webhook bad signature returns 401;
- too large body returns 413;
- unknown slug does not leak details;
- existing tests remain green.

Обязательно выполнить:
npm run check
npm test
npm run smoke

Финальный отчёт:
1. Какие защиты добавлены.
2. Какие env переменные появились.
3. Что проверено.
4. Что всё ещё должно быть решено Cloudflare/WAF, а не backend.
```

