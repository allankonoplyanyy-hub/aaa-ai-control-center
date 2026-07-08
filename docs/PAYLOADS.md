# Примеры payloads и тестирование вебхуков

Все примеры лежат в `test-payloads/`. Backend принимает два формата:

1. **Простой (provider) формат** — плоский JSON (`message_text`, `user_id`, ...). Подходит для
   Manychat / Wazzup / Chat2Desk / кастомных шлюзов и для `/api/demo/message`.
2. **Meta-формат** — нативные webhook'и Instagram / WhatsApp Cloud API (`entry[].changes[]...`).
   Backend разбирает батчи, пропускает echo-сообщения и delivery-статусы.

## Файлы

| Файл | Формат | Что проверяет |
|---|---|---|
| `instagram-message.json` | простой | базовый IG-вход |
| `whatsapp-message.json` | простой | базовый WA-вход |
| `lead-ready.json` | простой | горячий лид (есть телефон) |
| `instagram-meta-webhook.json` | Meta | реальный IG webhook |
| `whatsapp-meta-webhook.json` | Meta | реальный WA webhook |
| `whatsapp-status-receipt.json` | Meta | delivery-статус (должен быть пропущен) |

## 1. Demo-эндпоинт (без подписи, локально)

```bash
curl -X POST http://localhost:4300/api/demo/message \
  -H "Content-Type: application/json" \
  --data @test-payloads/lead-ready.json
```

Ожидаемо: `lead.grade = "hot"`, `lead.phone` заполнен, `crm`/`telegram` = skipped (если не настроены).

## 2. Generic provider (shared-secret)

Если задан `PROVIDER_WEBHOOK_SECRET`, добавьте заголовок:

```bash
curl -X POST http://localhost:4300/webhooks/generic \
  -H "Content-Type: application/json" \
  -H "x-aaa-provider-secret: <PROVIDER_WEBHOOK_SECRET>" \
  --data @test-payloads/instagram-message.json
```

## 3. Meta webhook с HMAC-подписью (Instagram / WhatsApp)

Meta подписывает тело запроса заголовком `X-Hub-Signature-256: sha256=<hmac>`, где hmac —
HMAC-SHA256 от **сырого тела** на ключе `META_APP_SECRET`. Сгенерировать подпись для теста:

```bash
SECRET="your_meta_app_secret"
BODY=$(cat test-payloads/whatsapp-meta-webhook.json)
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SECRET" | awk '{print $2}')"

curl -X POST http://localhost:4300/webhooks/whatsapp \
  -H "Content-Type: application/json" \
  -H "X-Hub-Signature-256: $SIG" \
  --data "$BODY"
```

> ⚠️ Подпись считается от **точно того же байтового тела**, что отправляется. Не форматируйте JSON
> между подписанием и отправкой — иначе подпись не сойдётся.

Если `META_APP_SECRET` пуст и `REQUIRE_WEBHOOK_SIGNATURE=false`, проверка пропускается (удобно для
локальной отладки). В production задайте `META_APP_SECRET` и `REQUIRE_WEBHOOK_SIGNATURE=true`.

## 4. Проверка дедупликации

Отправьте один и тот же Meta-payload дважды — второй ответ будет содержать
`skipped: [{ reason: "duplicate" }]` (или `skipped: true` для одиночного сообщения).

## 5. Проверка пропуска статусов

`whatsapp-status-receipt.json` не содержит `messages`, только `statuses` — backend ответит
`{ ok: true, skipped: true, reason: "..." }` и ничего не обработает (это правильно — иначе будут петли).

## Контракт ответа AI (что отдаёт `ai`)

```json
{
  "reply": "текст клиенту",
  "intent": "price",
  "segment": "warm",
  "stage": "qualification",
  "lead_score": 45,
  "lead_ready": false,
  "handoff_required": false,
  "follow_up_needed": true,
  "follow_up_delay_hours": 24,
  "tags": ["price_question"],
  "lead_data": { "name": "", "phone": "", "business_niche": "", "interest": "", "budget": "", "comment": "" },
  "manager_summary": "",
  "next_best_action": "задать уточняющий вопрос",
  "meta": { "parseError": false }
}
```

Поля жёстко валидируются и нормализуются в `src/ai/contract.js` (enum для intent/segment/stage,
clamp для чисел), поэтому даже «грязный» ответ модели не сломает downstream-логику.
