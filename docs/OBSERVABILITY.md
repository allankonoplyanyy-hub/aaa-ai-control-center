# Observability и Alerts (Phase 5)

Как понять, что происходит с платформой на 100+ компаний: метрики, здоровье,
классифицированные ошибки и алерты — без внешних сервисов (Prometheus/Grafana
не требуются; всё отдаёт сам backend).

## Endpoints (что смотреть)

| Endpoint | Кому | Что отдаёт |
|---|---|---|
| `GET /api/admin/health` | platform admin | Светофор `ok / degraded / critical`, очередь (waiting/active/deadLetter/oldestWaitingAt/stale), worker (heartbeat, lastProcessedAt, lastCompletedJobAt), какие алерты только что сработали |
| `GET /api/admin/metrics` | platform admin | HTTP-метрики (total, 2xx/4xx/5xx, rate-limited, auth/CSRF failures, p50/p90/p99 latency, топ-роуты), последние классифицированные ошибки, последние алерты, worker, очередь |
| `GET /api/companies/:id/metrics` | RBAC: viewer+ **своей** компании | Счётчики компании (inbound accepted/skipped, AI success/fail/limit, leads, CRM sent/skipped/failed, channel sent/skipped/failed, rateLimited), lastSuccessAt / lastErrorAt / lastError, usage+limits+queue pressure |
| `GET /api/companies/:id/usage` | RBAC: viewer+ | Месячный usage + лимиты + percentUsed + overLimit (Phase 4) |

RBAC: platform admin (emergency secret / глобальный admin/owner) видит всё;
operator/viewer — только компании, к которым им выдан доступ; чужая компания → 403.

## Статусы `/api/admin/health`

- **ok** — dead-letter нет, очередь не копится.
- **degraded** — waiting ≥ 50 (backlog растёт; проверь worker и провайдеров).
- **critical** — есть dead-letter ИЛИ очередь stale (waiting лежит > 5 мин и
  worker её не разбирает).

Worker-сигналы: `inProcessActive`/`lastHeartbeatAt` — heartbeat **этого**
процесса (актуально в dev, когда worker in-process). В production worker —
отдельный процесс, поэтому смотри кросс-процессный сигнал
`lastCompletedJobAt` (из таблицы jobs) и `queue.stale`.

## Alert rules

Алерт = событие `alert.<rule>` в event-логе компании (или платформы) + запись
в ленте `/api/admin/metrics → alerts`. **Cooldown 15 минут** на пару
rule+company — одинаковые алерты не спамят.

| Rule | Severity | Когда |
|---|---|---|
| `dead_letter` | critical | В очереди есть dead-letter задачи |
| `queue_backlog` | warning | waiting ≥ 50 |
| `queue_stale` | critical | Очередь стоит: задачи ждут > 5 мин, worker не обрабатывает |
| `ai_usage_high` | warning | Компания использовала ≥ 80% дневного AI-бюджета |
| `ai_limit_exceeded` | warning | AI-бюджет исчерпан, включён fallback |
| `rate_limited_often` | warning | Rate-limit по компании бьётся многократно (спам или тесный план) |
| `crm_failures` | warning | Ошибка отправки лида в Bitrix24/Telegram |
| `channel_failures` | warning | Ошибка авто-ответа в канал (IG/WA/TG) |
| `openai_unavailable` | warning | Вызов OpenAI упал, работаем на fallback |
| `inactive_webhook` | info | Webhook приходит в неактивную компанию |

## Классификация ошибок

Единый словарь (`src/services/errorClassifier.js`), используется в логах,
событиях dead-letter и ленте ошибок: `auth_error`, `csrf_error`,
`rate_limited`, `validation_error`, `provider_timeout`, `provider_auth_error`,
`openai_error`, `crm_error`, `channel_error`, `queue_error`, `internal_error`.

## Что делать при…

- **dead_letter / queue_stale**: `GET /api/admin/queue` → смотри `deadLetter[].last_error`
  и `kind` в событии. `provider_auth_error` → обнови токен канала/CRM у компании;
  `provider_timeout` → провайдер лежал, можно пере-enqueue; `queue_error`/`no_handler` —
  баг, смотри логи worker.
- **openai_unavailable / openai_error**: проверь ключ компании (`openai.apiKey`),
  статус OpenAI, баланс. Клиенты продолжают получать deterministic-fallback ответы.
- **crm_failures**: проверь `bitrix24.webhookUrl` / `telegram.botToken+managerChatId`;
  сам лид НЕ потерян — он в панели (`/api/companies/:id/leads`).
- **channel_failures**: токен канала истёк/отозван — «Проверить настройки» в панели канала.
- **ai_usage_high**: подними план или `limits.dailyAiMessages` (см. docs/COMPANY_LIMITS.md).
- **rate_limited_often**: смотри событие — какой канал; либо спам по slug, либо поднять
  `limits.inboundPerMinute`.

## Гарантии по памяти и секретам

- Все in-memory структуры ограничены: latency-кольцо 1000 замеров, ≤200 роутов
  (переполнение в `__other__`), ≤500 компаний (LRU-вытеснение), ≤50 ошибок,
  ≤100 алертов.
- Redaction в logger усилен (Bearer/JWT-подобные, OpenAI `sk-*`, Telegram-токены
  в обеих формах, Meta/WhatsApp `EAA*`, Bitrix24 `/rest/N/code`, cookie
  `aaa_session`/`aaa_csrf`, поля password/csrf_token/webhook_url — включая
  **вложенный** JSON с экранированными кавычками). Покрыто unit-тестом.
- Метрики/алерты никогда не бросают исключения в пайплайн (fail-open).

## Multi-instance примечание

HTTP-метрики и heartbeat — per-process. Очередь/usage/события — repo-backed и
общие. При переходе на несколько инстансов выносить счётчики за Redis (см. roadmap).
