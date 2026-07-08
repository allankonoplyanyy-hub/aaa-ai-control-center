# Надёжность интеграций (Phase 6)

Как платформа общается с внешними API — Telegram, Instagram/Meta, WhatsApp
Cloud, Bitrix24, OpenAI — и что происходит, когда они лимитируют, падают или
получают кривой токен.

## Единый provider-контракт

Все отправки возвращают один формат (legacy-поля `sent/status/reason/error`
сохранены):

```js
{
  ok: boolean,          // запрос удался
  sent: boolean,        // сообщение/лид реально отправлены
  skipped: boolean,     // не настроено — сети не было вообще
  provider: "telegram" | "instagram" | "whatsapp" | "bitrix24" | "openai",
  reason: string,       // человекочитаемо, БЕЗ токенов и URL
  statusCode?: number,
  retryable?: boolean,
  errorKind?: string,   // словарь errorClassifier
  externalId?: string   // id лида Bitrix24 / message_id Telegram/Graph
}
```

## Retry-политика (providerHttp.js — одно место для всех)

| Ситуация | Поведение |
|---|---|
| Network error / timeout (AbortError) / 408 / 429 / 5xx | **retryable**: exponential backoff + jitter внутри вызова; из worker-задачи — throw → очередь ретраит → dead-letter после maxAttempts |
| 400 / 401 / 403 / 404 / 422 | **терминально**: ровно один вызов, `{sent:false, error, errorKind, retryable:false}` → событие + алерт, **без retry-шторма** |
| Не настроено (нет токена/URL) | `skipped:true`, сеть не трогается |
| Telegram HTTP 200 + `ok:false` (chat not found и т.п.) | терминально (особенность Bot API) |

Классификация: 429 → `rate_limited`; 401/403 → `provider_auth_error`;
400/404/422 → `validation_error`; timeout/network → `provider_timeout`;
5xx → `openai_error` / `crm_error` / `channel_error` по провайдеру.

## Безопасность

- Токены никогда не попадают в `reason`/события/логи (reason строится из
  тел ответов провайдеров: Graph `error.message`, Telegram `description`).
- Instagram: токен переехал из query-параметра URL в `Authorization`-заголовок —
  не светится в access-логах и сообщениях об ошибках.
- Redaction в logger дополнительно режет `EAA*`, `bot<id>:<token>`, `sk-*`,
  Bitrix24 `/rest/N/code` (см. docs/OBSERVABILITY.md).

## Health интеграций

`GET /api/companies/:id/integrations/health` (RBAC: viewer+ своей компании,
platform admin — любой; чужая → 403). Для каждого из шести провайдеров:

```json
{ "configured": true, "status": "ok | warning | not_configured", "warnings": ["..."] }
```

Config-derived (без live-запросов — быстро и детерминированно) + счётчики
ошибок текущей сессии (crmFailed/aiFail/channelFailed из metrics). Типичные
warnings: Telegram без `managerChatId` или `webhookSecret`; Meta-режим без
`metaAppSecret`; WhatsApp Cloud без `phoneNumberId`; widget без
`providerWebhookSecret`.

Live-проверки — существующими кнопками: `POST /api/companies/:id/telegram/set-webhook`,
`/telegram/test`, `/instagram/check`, `/instagram/test`.

## Как настроить (кратко)

- **Telegram**: `telegram.botToken` (+ `managerChatId` для лидов,
  `webhookSecret` для подписи) → «Сохранить и установить webhook» в панели.
- **Instagram**: provider-режим — `instagram.replyUrl`+`instagram.token`;
  Meta-режим — `pageAccessToken`+`pageId`+`metaAppSecret`+`verifyToken`,
  webhook `/webhooks/<slug>/instagram`.
- **WhatsApp**: провайдер (`whatsapp.replyUrl`+`token`) или Cloud API
  (`cloudAccessToken`+`phoneNumberId`+`metaAppSecret`).
- **Bitrix24**: входящий вебхук с правом `crm.lead.add` → `bitrix24.webhookUrl`
  (+ `assignedById`, `minLeadScore`).
- **OpenAI**: `openai.apiKey` (+ `openai.model`); бюджет — docs/COMPANY_LIMITS.md.

## Что делать при dead-letter

`GET /api/admin/queue` → `deadLetter[].last_error` и `kind` в событии
`queue.dead_letter`:

- `provider_auth_error` — обнови токен/URL у компании (health покажет warning);
- `provider_timeout` / 5xx — провайдер лежал; после починки пере-enqueue вручную
  или дождись новых сообщений;
- `rate_limited` — подними план/лимиты или снизь трафик;
- `queue_error` (`no_handler`) — баг кода, смотри логи worker.

Лид при падении CRM **не теряется** — он в панели (`/api/companies/:id/leads`),
алерт `crm_failures` укажет на проблему.
