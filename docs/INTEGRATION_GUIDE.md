# Integration Guide

РџРѕС€Р°РіРѕРІРѕРµ РїРѕРґРєР»СЋС‡РµРЅРёРµ AAA AI Channel Backend РѕС‚ Р»РѕРєР°Р»СЊРЅРѕР№ РїСЂРѕРІРµСЂРєРё РґРѕ production.

## 1. Р›РѕРєР°Р»СЊРЅР°СЏ РїСЂРѕРІРµСЂРєР° (demo, Р±РµР· РєР»СЋС‡РµР№)

```bash
cp .env.example .env
npm start
```

```bash
curl -X POST http://localhost:4300/api/demo/message \
  -H "Content-Type: application/json" \
  -d '{"user_id":"demo-1","user_name":"РђР»РµРєСЃРµР№","message_id":"m1","message_text":"РџСЂРёРІРµС‚, СЃРєРѕР»СЊРєРѕ СЃС‚РѕРёС‚ AI-РјРµРЅРµРґР¶РµСЂ РґР»СЏ Instagram?"}'
```

РџСЂРѕРІРµСЂСЊС‚Рµ С‚РµСЃС‚С‹: `npm run test:all`.

## 2. OpenAI

```text
OPENAI_API_KEY=your_key
OPENAI_MODEL=gpt-4o-mini
```

Р‘РµР· РєР»СЋС‡Р° backend СЂР°Р±РѕС‚Р°РµС‚ РІ demo-СЂРµР¶РёРјРµ. РџСЂРё СЃР±РѕРµ OpenAI (С‚Р°Р№РјР°СѓС‚/5xx) вЂ” Р°РІС‚Рѕ-РґРµРіСЂР°РґР°С†РёСЏ РІ demo,
Р·Р°РїСЂРѕСЃ РЅРµ РїР°РґР°РµС‚. РўР°Р№РјР°СѓС‚ Рё С‡РёСЃР»Рѕ СЂРµС‚СЂР°РµРІ РЅР°СЃС‚СЂР°РёРІР°СЋС‚СЃСЏ (`OPENAI_TIMEOUT_MS`, `OPENAI_MAX_RETRIES`).

## 3. Р‘РµР·РѕРїР°СЃРЅРѕСЃС‚СЊ РІРµР±С…СѓРєРѕРІ (Р’РђР–РќРћ)

| РљР°РЅР°Р» | Endpoint | РљР°Рє Р·Р°С‰РёС‰С‘РЅ |
|---|---|---|
| Instagram / WhatsApp (Meta) | `/webhooks/instagram`, `/webhooks/whatsapp` | HMAC `X-Hub-Signature-256` РЅР° `META_APP_SECRET` |
| Generic provider | `/webhooks/generic` | Р·Р°РіРѕР»РѕРІРѕРє `x-aaa-provider-secret` = `PROVIDER_WEBHOOK_SECRET` |
| Meta verification | `GET /webhooks/meta` | `WEBHOOK_VERIFY_TOKEN` |
| РђРґРјРёРЅРєР° `/api/*` | вЂ” | Р·Р°РіРѕР»РѕРІРѕРє `x-aaa-secret` = `WEBHOOK_SECRET` |

Р’ production: `META_APP_SECRET` Р·Р°РґР°РЅ, `REQUIRE_WEBHOOK_SIGNATURE=true`. РљР°Рє СЃС‡РёС‚Р°С‚СЊ РїРѕРґРїРёСЃСЊ РґР»СЏ С‚РµСЃС‚Р° вЂ”
СЃРј. [PAYLOADS.md](PAYLOADS.md).

## 4. Instagram

```text
Instagram Business в†’ Provider СЃ webhook в†’ POST /webhooks/instagram в†’ AAA AI Backend в†’ INSTAGRAM_REPLY_URL
```

Р§С‚Рѕ РЅСѓР¶РЅРѕ Сѓ provider: URL РІС…РѕРґСЏС‰РёС…, URL РѕС‚РїСЂР°РІРєРё, API token, ID РїРѕР»СЊР·РѕРІР°С‚РµР»СЏ РІ payload.
РџРѕРґРґРµСЂР¶РёРІР°СЋС‚СЃСЏ Рё РЅР°С‚РёРІРЅС‹Рµ Meta webhook'Рё (Р±Р°С‚С‡Рё, echo-СЃРѕРѕР±С‰РµРЅРёСЏ РѕС‚Р±СЂР°СЃС‹РІР°СЋС‚СЃСЏ).

```text
INSTAGRAM_REPLY_URL=https://provider.example.com/send-message
INSTAGRAM_PROVIDER_TOKEN=provider_token
AUTO_SEND_REPLIES=true   # РІРєР»СЋС‡Р°С‚СЊ С‚РѕР»СЊРєРѕ РїРѕСЃР»Рµ РїСЂРѕРІРµСЂРєРё
```

## 5. WhatsApp

Provider:

```text
WHATSAPP_REPLY_URL=https://provider.example.com/send-whatsapp
WHATSAPP_PROVIDER_TOKEN=provider_token
```

WhatsApp Cloud API:

```text
WHATSAPP_ACCESS_TOKEN=meta_token
WHATSAPP_PHONE_NUMBER_ID=phone_number_id
WHATSAPP_GRAPH_API_VERSION=v20.0
```

Delivery-СЃС‚Р°С‚СѓСЃС‹ (`statuses`) Р°РІС‚РѕРјР°С‚РёС‡РµСЃРєРё РёРіРЅРѕСЂРёСЂСѓСЋС‚СЃСЏ вЂ” РїРµС‚РµР»СЊ РѕС‚РІРµС‚РѕРІ РЅРµ Р±СѓРґРµС‚.

## 6. CRM Bitrix24

РЎРѕР·РґР°Р№С‚Рµ inbound webhook СЃ РїСЂР°РІР°РјРё CRM.

```text
BITRIX24_WEBHOOK_URL=CHANGE_ME_BITRIX24_WEBHOOK_URL
BITRIX24_ASSIGNED_BY_ID=1
BITRIX24_MIN_LEAD_SCORE=0
```

РџСЂРё `lead_ready`/`handoff_required` backend СЃРѕР±РёСЂР°РµС‚ Р»РёРґ (СЃ lead score Рё grade) Рё СЃРѕР·РґР°С‘С‚ РµРіРѕ РІ Bitrix24
С‡РµСЂРµР· РѕС‡РµСЂРµРґСЊ СЃ retry. РќРµСѓРґР°С‡Рё РїРѕРїР°РґР°СЋС‚ РІ `data/dead-letter.json`.

## 7. Telegram РјРµРЅРµРґР¶РµСЂСѓ

```text
TELEGRAM_BOT_TOKEN=...
TELEGRAM_MANAGER_CHAT_ID=...
```

РњРµРЅРµРґР¶РµСЂ РїРѕР»СѓС‡Р°РµС‚ РєР°СЂС‚РѕС‡РєСѓ Р»РёРґР° (РєР°РЅР°Р», РёРјСЏ, С‚РµР»РµС„РѕРЅ, РЅРёС€Р°, score, СЂРµР·СЋРјРµ, next action).

## 8. РќРёС€Рё Рё Р±Р°Р·Р° Р·РЅР°РЅРёР№

- `COMPANY_NICHE` вЂ” РєР»СЋС‡ РёР· `knowledge/niches.json` (`general`, `education`, `beauty`, `ecommerce`,
  `realestate`, `services`). РњРѕР¶РЅРѕ РґРѕР±Р°РІРёС‚СЊ СЃРІРѕСЋ РЅРёС€Сѓ вЂ” Р±РµР· РёР·РјРµРЅРµРЅРёСЏ РєРѕРґР°.
- `knowledge/company.md` вЂ” С„Р°РєС‚С‹ Рѕ РєРѕРјРїР°РЅРёРё/С†РµРЅР°С…/РїСЂРѕС†РµСЃСЃРµ; РёРЅР¶РµРєС‚РёС‚СЃСЏ РІ РїСЂРѕРјРїС‚.
- РќРёС€Р° РѕРїСЂРµРґРµР»СЏРµС‚СЃСЏ РїРѕ `COMPANY_NICHE`, Р° РІ demo-СЂРµР¶РёРјРµ вЂ” РµС‰С‘ Рё РїРѕ РєР»СЋС‡РµРІС‹Рј СЃР»РѕРІР°Рј СЃРѕРѕР±С‰РµРЅРёСЏ.

## 9. РџСЂРѕРёР·РІРѕРґРёС‚РµР»СЊРЅРѕСЃС‚СЊ РїРѕРґ Meta

Р’ production РІРєР»СЋС‡РёС‚Рµ `PROCESS_MODE=async`: backend РјРіРЅРѕРІРµРЅРЅРѕ РѕС‚РІРµС‡Р°РµС‚ Meta `200 OK`, Р° AI/CRM/РѕС‚РїСЂР°РІРєСѓ
РѕР±СЂР°Р±Р°С‚С‹РІР°РµС‚ РІ С„РѕРЅРµ. Р­С‚Рѕ СЃРЅРёР¶Р°РµС‚ СЂРёСЃРє С‚Р°Р№РјР°СѓС‚РѕРІ Meta Рё РїРѕРІС‚РѕСЂРЅС‹С… РґРѕСЃС‚Р°РІРѕРє (РґСѓР±Р»РёРєР°С‚С‹ РІСЃС‘ СЂР°РІРЅРѕ РѕС‚СЃРµРєР°СЋС‚СЃСЏ
РґРµРґСѓРїР»РёРєР°С†РёРµР№). Р’ `inline`-СЂРµР¶РёРјРµ (РїРѕ СѓРјРѕР»С‡Р°РЅРёСЋ) РѕС‚РІРµС‚ СЃРѕРґРµСЂР¶РёС‚ РїРѕР»РЅС‹Р№ СЂРµР·СѓР»СЊС‚Р°С‚ вЂ” СѓРґРѕР±РЅРѕ РґР»СЏ provider'РѕРІ,
РєРѕС‚РѕСЂС‹Рј РЅСѓР¶РµРЅ РѕС‚РІРµС‚ СЃРёРЅС…СЂРѕРЅРЅРѕ.

## 10. Р§С‚Рѕ РїСЂРѕРґР°РІР°С‚СЊ РєР»РёРµРЅС‚Сѓ

```text
AI-РјРµРЅРµРґР¶РµСЂ 24/7 (Instagram/WhatsApp) В· РєРІР°Р»РёС„РёРєР°С†РёСЏ Р·Р°СЏРІРѕРє В· CRM-РёРЅС‚РµРіСЂР°С†РёСЏ В·
СѓРІРµРґРѕРјР»РµРЅРёСЏ РјРµРЅРµРґР¶РµСЂСѓ В· РёСЃС‚РѕСЂРёСЏ РґРёР°Р»РѕРіРѕРІ В· lead scoring В· Р±Р°Р·Р° Р·РЅР°РЅРёР№ РїРѕРґ РЅРёС€Сѓ
```

Р”Р»СЏ РїСЂРѕРµРєС‚РѕРІ 1M+ С‚Рі РґРѕР±Р°РІР»СЏР№С‚Рµ: Р°РґРјРёРЅ-РїР°РЅРµР»СЊ, Р°РЅР°Р»РёС‚РёРєСѓ, Postgres, РЅРµСЃРєРѕР»СЊРєРѕ РєР°РЅР°Р»РѕРІ,
РєР°СЃС‚РѕРјРЅС‹Рµ РёРЅС‚РµРіСЂР°С†РёРё, SLA Рё РїРѕРґРґРµСЂР¶РєСѓ. Р¤РёРЅР°Р»СЊРЅР°СЏ РїСЂРѕРІРµСЂРєР° вЂ” [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md).

