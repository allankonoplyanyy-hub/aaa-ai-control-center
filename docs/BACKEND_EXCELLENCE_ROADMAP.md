# AAA AI Backend Excellence Roadmap

Цель: довести backend до уровня production SaaS, который можно уверенно пилотировать на 100+ компаний и постепенно масштабировать дальше.

## Принципы

- Не переписывать всё за один раз.
- Каждый слой закрывать тестами.
- API-контракты менять только осознанно.
- Multi-tenant isolation важнее скорости разработки.
- Любая интеграция должна быть observable: события, ошибки, retries, dead-letter.
- Секреты не должны попадать в ответы API, логи, события и frontend.

## Phase 1 — Hardening текущего backend

Статус: первый production-hardening слой закрыт, следующий слой — router/auth cleanup.

Что входит:

- Security headers для JSON/text ответов.
- Регрессионные smoke-тесты для email/password доступа к legacy endpoint’ам.
- Проверка, что owner/admin Bearer token работает в старых и новых API.
- Единый подход к 401/403.
- Документирование архитектурных границ.
- Строгая верификация per-company webhooks (2026-07-02): `src/services/webhookVerify.js` —
  один проверенный модуль для generic/telegram/instagram/whatsapp. С
  `REQUIRE_WEBHOOK_SIGNATURE=1` ненастроенный секрет теперь ОТКЛОНЯЕТ POST
  (раньше strict-флаг игнорировался v2-путём); сравнение секретов constant-time;
  событие `webhook.rejected_unverified`. Пилотный режим (флаг выкл.) не изменён.
- Анти-enumeration тайминг логина (2026-07-02): при неизвестном email выполняется
  dummy-scrypt, так что время ответа не выдаёт существование аккаунта.
- Readiness-статусы `jwt_auth` / `webhook_signatures` вычисляются из реального
  конфига, а не захардкожены.

## Phase 2 — Router cleanup

Статус: СДЕЛАНО (2026-07-02). server.js: 334 → 149 строк (тонкий entrypoint: boot,
rate limit, порядок роутеров, error handling). Новые модули:

- `src/api/legacyRoutes.js` — legacy webhooks + inbound pipeline + legacy admin API.
  Две фазы: `handleLegacyCore` (до v2) и `handleLegacyAdminReads` (ПОСЛЕ v2 —
  broad `GET /api/*` gate иначе отдавал бы 401 на v2 RBAC-роуты вроде
  GET /api/companies для operator-токена);
- `src/api/authRoutes.js` — /api/auth/* (login/logout/me/password) из v2Routes;
- `src/api/routeHelpers.js` — общие matchPath + audit;
- `isPlatformAdminRequest` в auth/access.js — единый platform-admin guard
  (убран приватный дубль platformAdminAllowed из server.js).

URL и форматы ответов НЕ менялись; smoke 53/53 (в т.ч. новые: legacy без auth -> 401,
emergency secret -> 200, owner token -> 200).

Осталось на следующие фазы: полноценный route registry, декомпозиция самого
v2Routes.js по доменам (companies/admin/integrations).

## Phase 3 — Auth and Sessions

Сейчас:

- Bearer token;
- emergency WEBHOOK_SECRET;
- DB-checked token version.

Статус: ядро СДЕЛАНО (2026-07-02).

- HttpOnly cookie mode — СДЕЛАНО: login выставляет `aaa_session` (HttpOnly,
  SameSite=Lax, Path=/, Max-Age = SESSION_TTL_SEC, Secure в production /
  COOKIE_SECURE). Тот же подписанный токен, что и Bearer; `resolveUser` читает
  Bearer -> cookie (Bearer приоритетнее). Модули: `src/auth/cookies.js`.
- CSRF (double-submit) — СДЕЛАНО: `src/auth/csrf.js` + центральный гейт в
  server.js. Требуется ТОЛЬКО для cookie-auth записей в `/api/*`; Bearer,
  GET/HEAD/OPTIONS, webhooks/widget/secret-automation — освобождены. Login
  возвращает `csrfToken` + `csrfHeader` (x-aaa-csrf) и ставит JS-читаемую
  `aaa_csrf`; refresh через GET /api/auth/csrf.
- Logout — чистит обе cookie + прежний token_version bump.
- ENV: SESSION_COOKIE_NAME, SESSION_TTL_SEC, CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME, COOKIE_SECURE (см. .env.example).
- Rate limit на login — сделано (`AUTH_LOGIN_WINDOW_MS`, `AUTH_LOGIN_MAX`).
- Audit login/logout/password reset — сделано ранее (Phase A).
- Frontend переведён на cookie-first режим (2026-07-02, public/app.js):
  api() шлёт credentials:same-origin + CSRF-заголовок на write; login проверяет
  cookie через /api/auth/me (public) и НЕ хранит токен в localStorage, если
  cookie работает (Bearer остаётся fallback'ом, напр. при COOKIE_SECURE за http);
  session restore при загрузке через cookie-me; «Сессия истекла» — только если
  сессия реально была; CSRF-403 -> GET /api/auth/csrf -> один повтор; logout
  чистит csrf-state. Emergency secret flow не тронут. Проверено вручную в
  браузере: login-форма, restore после reload, write с CSRF, авто-retry, logout.

Осталось: refresh/session lifecycle (sliding expiry), optional 2FA.

## Phase 4 — Multi-tenant isolation

Уже есть:

- companyId в job;
- per-company settings/secrets;
- RBAC;
- readiness batching.

Сделано (Phase 4, 2026-07-02) — см. docs/COMPANY_LIMITS.md:

- per-company quotas и rate limits: планы starter/growth/business/enterprise
  (алиасы start/production сохранены), overrides через `limits.*` настройки;
- inbound webhook: мягкий 200-skip (rate/queue) + события, без retry-штормов;
- widget: жёсткий 429 + Retry-After;
- AI-бюджет day/month: OpenAI не вызывается при превышении, детерминированный
  fallback, событие `ai.limit_exceeded`, без мусорных лидов;
- очередь: `countActiveJobs` + cap `maxQueuedJobs` перед enqueue;
- usage counters расширены (ai_messages, leads_created, crm_jobs,
  channel_replies, failed_jobs, dead_letter_jobs) + новая `usage_daily`;
- GET /api/companies/:id/usage отдаёт limits/percentUsed/overLimit/queue.

Осталось:

- тесты на все write endpoints: чужая company -> 403 (частично покрыто);
- anti-enumeration mode для company id;
- вынести per-minute окна за Redis для мульти-инстанса.

## Phase 8–10 (Admin UX + Load 100 + Pilot Kit) — СДЕЛАНО (2026-07-04)

- **Phase 8 (Admin Panel Production UX)**: Dashboard-сводка (6 ops-карточек:
  компании по статусам, алерты, очередь, AI-риск, backup age, worker) + лента
  алертов с переходом к компании; карточки компаний с lifecycle-тегами и
  действиями (пауза/архив/восстановить/экспорт/мягкое удаление — все опасные
  через confirmation, удаление через ввод slug); новый экран «Здоровье»:
  lifecycle, usage-бары AI-бюджета, редактор limits.*-overrides, 6 карточек
  интеграций, data safety. Cookie+CSRF auth не тронуты. docs/ADMIN_PANEL_GUIDE.md.
- **Phase 9 (Load 100)**: `npm run load:100` (tools/load-100-companies.mjs) —
  реальный сервер+worker in-process, 100×3 сообщений, demo AI (ноль внешних
  вызовов/затрат). Эталон: ACK p50 4.2ms/p99 34.8ms, worker 1172 msg/s,
  dead-letter 0, изоляция ✓, limits ✓, readiness 101 компании за 6ms, метрики
  bounded → PASS. docs/LOAD_TESTING_100_COMPANIES.md.
- **Phase 10 (Pilot Kit)**: PILOT_LAUNCH_KIT.md (env/HTTPS/интеграции/rollback/
  критерии успеха), CLIENT_ONBOARDING.md, INCIDENT_RESPONSE.md (по kind'ам
  ошибок), COMMERCIAL_PACK.md (цены/пилот/поддержка/воронка/шаблон отчёта;
  оформленные материалы — commercial-materials/designed/).

## Phase 7 (Data Safety / Backup / Tenant Lifecycle) — СДЕЛАНО (2026-07-03)

См. docs/DATA_SAFETY.md + docs/TENANT_LIFECYCLE.md. Кратко:

- lifecycle: active/paused/archived/soft_deleted; archived+soft_deleted read-only
  (409 на записи); soft_deleted скрыта из списков (?includeDeleted=1 для админа);
  POST /api/companies/:id/status (admin+; soft_deleted — только platform admin);
- safe delete: DELETE /api/companies/:id — только platform admin, только с
  ?confirm=<slug>; клиент = ВСЕГДА soft delete; hard (force=true) — только lt-*;
  audit на каждый шаг; restore одним статус-запросом;
- export: GET /api/companies/:id/export — все данные клиента, секреты не
  читаются вовсе (isSet-флаги), объёмы bounded (services/companyExport.js);
- retention: npm run retention:cleanup (dry-run по умолчанию, --yes для запуска;
  events 90д, finished jobs 30д, audit не чистится) + pruneEvents/
  pruneFinishedJobs в обоих репозиториях;
- production check: backup_fresh (< 7 дней) добавлен к backup_present;
  backupStatus() вынесен в services/dataSafety.js (тестируемый);
- алиасы npm run backup:postgres / restore:postgres.

## Phase 6 (Provider Integrations Reliability) — СДЕЛАНО (2026-07-03)

См. docs/INTEGRATIONS_RELIABILITY.md. Кратко:

- `src/services/providerHttp.js` — единый HTTP-клиент провайдеров: timeout,
  retry ТОЛЬКО для transient (network/408/429/5xx), терминальные 4xx без
  retry-шторма, errorKind, reason без токенов/URL;
- `companySenders.js` переведён на единый контракт (ok/sent/skipped/provider/
  reason/statusCode/retryable/errorKind/externalId; legacy-поля сохранены):
  401 от Bitrix/Telegram больше НЕ уходит в 5 ретраев и dead-letter — один
  event + alert; Telegram 200+ok:false (chat not found) — терминально;
- OpenAI-ошибки классифицируются (quota→rate_limited, key→provider_auth_error);
- instagramAdmin: токен из URL-query перенесён в Authorization-заголовок;
  telegramAdmin — через providerCall (timeout + 1 retry);
- GET /api/companies/:id/integrations/health — статус 6 провайдеров с
  warnings, RBAC per-company, без live-запросов и без секретов.

Осталось: pere-enqueue dead-letter из панели одной кнопкой; live-probe режим
health (опционально, за отдельной кнопкой).

## Phase 5 (Observability) — СДЕЛАНО (2026-07-03)

См. docs/OBSERVABILITY.md. Кратко:

- `src/services/metrics.js` — bounded HTTP-метрики (p50/p90/p99, классы статусов,
  rate-limited/auth/CSRF failures, топ-роуты), per-company счётчики
  (inbound/AI/leads/CRM/channel, lastSuccess/lastError), worker heartbeat;
- `src/services/errorClassifier.js` — 11 стабильных kind'ов ошибок;
- `src/services/alerts.js` — 10 правил, cooldown 15 мин, событие `alert.<rule>`;
- endpoints: GET /api/admin/metrics, GET /api/admin/health,
  GET /api/companies/:id/metrics (RBAC);
- redaction в logger усилен (cookie/JWT/Meta/Telegram/password/вложенный JSON) +
  исправлен баг redact() со string-explosion на паттернах без capture-групп;
- всё in-memory bounded; метрики fail-open.

Осталось: экспорт в Prometheus-формате (когда появится инфраструктура), alert
push наружу (Telegram владельцу платформы).

## Phase 5 — Queue and Workers

Уже есть:

- Postgres durable queue;
- retries;
- dead-letter;
- worker process.

Нужно:

- worker concurrency per company;
- backpressure;
- stuck job recovery;
- delayed follow-up jobs;
- retry policy per provider;
- worker health heartbeat.

## Phase 6 — AI Runtime

Нужно:

- provider adapter layer: OpenAI, Claude, Gemini later;
- strict structured output schema;
- prompt versioning;
- model/fallback policy per company;
- conversation memory window with limits;
- evaluation set for 20-50 real dialogues.

## Phase 7 — Integrations

Telegram:

- already first-class.

Next:

- Instagram native Meta flow;
- WhatsApp Cloud API;
- Bitrix24 field mapping;
- AmoCRM;
- website widget domain restrictions;
- integration health checks.

## Phase 8 — Observability

Нужно:

- request metrics;
- latency percentiles;
- AI token usage;
- provider error rates;
- channel delivery status;
- per-company dashboard;
- exportable incident log.

## Phase 9 — Data Safety

Нужно:

- scheduled Postgres backup;
- restore drill;
- retention policies;
- audit log export;
- PII redaction in logs;
- secret rotation.

## Phase 10 — Load and Pilot

Перед пилотом:

- npm run test:all;
- live Postgres check;
- 100 companies load test;
- Telegram live test;
- website widget live test;
- OpenAI live test with balance;
- backup created;
- no lt-* companies in production DB.

## Current first slice

В этом релизе добавлены:

- security headers in src/utils/http.js;
- smoke regression for Bearer owner access to:
  - /api/control-center;
  - /api/settings;
  - /api/stats;
- smoke check for x-content-type-options: nosniff;
- login-specific fixed-window limiter for `/api/auth/login` with env overrides;
- unit coverage for isolated limiter buckets.


