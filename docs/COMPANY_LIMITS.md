# Per-company limits, quotas и AI-бюджет (Phase 4)

Защита платформы на 100+ компаний: одна компания не может перегрузить очередь,
сжечь общий OpenAI-бюджет, заспамить CRM/Telegram или помешать другим тенантам.

## Как считаются лимиты

Приоритет источников (выше — сильнее):

1. **Per-company overrides** — ключи `limits.*` в настройках компании
   (`POST /api/companies/:id/settings`). `0`/пусто = не задано.
2. **Колонка компании `monthly_message_limit`** (существующее поле схемы) —
   месячный потолок AI-сообщений.
3. **Дефолты плана** (`src/services/companyLimits.js` → `PLAN_LIMITS`).

Планы: `starter` · `growth` · `business` · `enterprise`.
Старые имена работают через алиасы: `start → starter`, `production → enterprise`,
неизвестный план → `starter`.

| Лимит | starter | growth | business | enterprise |
|---|---|---|---|---|
| AI-сообщений/день | 300 | 1 500 | 5 000 | 20 000 |
| AI-сообщений/месяц | 3 000 | 15 000 | 50 000 | 200 000 |
| Задач в очереди (waiting+active) | 200 | 500 | 1 500 | 5 000 |
| Widget сообщений/мин | 20 | 60 | 120 | 300 |
| Inbound сообщений/мин | 60 | 180 | 400 | 1 200 |
| Outbound авто-ответов/мин | 60 | 180 | 400 | 1 200 |

## Как поменять тариф или лимит

- **Тариф**: поле `plan` компании (создание компании или напрямую в БД).
- **Точечный override** (не меняя план):

```bash
curl -X POST $BASE/api/companies/$ID/settings \
  -H "x-aaa-secret: $SECRET" -H "content-type: application/json" \
  -d '{"limits.dailyAiMessages": 1000, "limits.widgetPerMinute": 50}'
```

Ключи: `limits.dailyAiMessages`, `limits.monthlyAiMessages`, `limits.maxQueuedJobs`,
`limits.widgetPerMinute`, `limits.inboundPerMinute`, `limits.outboundPerMinute`.

## Что происходит при превышении

| Где | Поведение | Событие |
|---|---|---|
| Webhook `/webhooks/:slug/:channel` (rate) | **200** `{skipped:"rate_limited"}` — мягко, чтобы Meta/Telegram не устроили retry-шторм | `webhook.rate_limited` |
| Webhook (очередь переполнена) | **200** `{skipped:"queue_limit"}` | `queue.company_limit_exceeded` |
| Website widget | **429** + `Retry-After` (браузеру можно) | `widget.rate_limited` |
| AI-бюджет (day/month) в worker | OpenAI **не вызывается**; детерминированный fallback-ответ; мусорный лид не создаётся | `ai.limit_exceeded` |
| Outbound авто-ответ канала | skip `{sent:false, skipped:"rate_limited"}` (без retry). CRM-пуши лидов **не** лимитируются — потерять лид хуже всплеска | `channel.reply.rate_limited` |

AI-бюджет учитывает только реальные вызовы OpenAI (demo-режим бесплатный и не
считается). Счётчик — repo-backed (`usage_daily` + `usage_counters`), переживает
рестарты и общий для web/worker процессов. Per-minute окна — in-process (как
существующий per-IP лимитер): точны для одного инстанса; для мульти-инстанса —
вынести за Redis (Phase 5+).

## Мониторинг

**`GET /api/companies/:id/usage`** (admin) — всё в одном:

```json
{
  "usage": { ...прежний месячный ряд... },
  "plan": "starter",
  "limits": { "dailyAiMessages": 300, ... },
  "today": { "aiMessages": 12, "messagesIn": 40 },
  "month": { "aiMessages": 180, "leadsCreated": 9, "failedJobs": 0, "deadLetterJobs": 0 },
  "percentUsed": { "daily": 4, "monthly": 6 },
  "overLimit": false,
  "queue": { "queued": 3, "limit": 200, "over": false }
}
```

**События** (`GET /api/companies/:id/events`): `webhook.rate_limited`,
`queue.company_limit_exceeded`, `widget.rate_limited`, `ai.limit_exceeded`,
`channel.reply.rate_limited`.

## Схема БД (идемпотентно, применяется `npm run migrate`)

- `usage_counters` + колонки: `ai_messages`, `leads_created`, `crm_jobs`,
  `channel_replies`, `failed_jobs`, `dead_letter_jobs` (ALTER ... IF NOT EXISTS).
- Новая таблица `usage_daily` (company_id, day, ai_messages, messages_in,
  widget_messages; UNIQUE(company_id, day), ON CONFLICT upsert).
