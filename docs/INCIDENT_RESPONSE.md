# Incident Response — что делать, когда что-то сломалось (Phase 10)

Первые 3 шага при ЛЮБОМ инциденте:

1. `GET /api/admin/health` → status + очередь + worker;
2. Панель → Dashboard → алерты (или `GET /api/admin/metrics`);
3. События компании: панель → Логи / `GET /api/companies/:id/events`.

Словарь ошибок (`kind`): docs/OBSERVABILITY.md. Ниже — сценарии.

## «Бот не отвечает»

1. Компания `active`? (панель → Здоровье; paused/archived — вебхуки пропускаются);
2. Вебхук доходит? события `webhook.received` есть → дальше; нет → см. «Webhook не приходит»;
3. Очередь: waiting растёт + worker без сигнала → перезапусти worker (`systemctl restart aaa-ai-worker`);
4. AI-режим: событие `ai.limit_exceeded` → бюджет исчерпан (подними лимит/план — COMPANY_LIMITS.md);
   `openai_unavailable` → см. «OpenAI error». Fallback-ответы при этом всё равно уходят.

## «Webhook не приходит»

- `webhook.rejected_unverified` в событиях → секрет/подпись не совпали: сверь
  secret в панели и у провайдера; при `REQUIRE_WEBHOOK_SIGNATURE=true` пустой секрет = отказ;
- событий нет вообще → проверь URL у провайдера (`/webhooks/<slug>/<channel>`, HTTPS),
  Telegram: кнопка «Проверить» покажет текущий webhook у бота;
- `webhook.rate_limited` / `queue.company_limit_exceeded` → лимиты: подними план или overrides.

## «Очередь растёт» (queue_backlog / queue_stale)

1. Worker жив? `health.worker.lastCompletedJobAt` свежий? Нет → рестарт worker;
2. Жив, но медленно → всплеск трафика: очередь догонится; следи за dead-letter;
3. Один tenant заливает → его `queue.company_limit_exceeded` уже защищает остальных.

## «OpenAI error»

- `provider_auth_error` → ключ компании неверен/отозван: обнови в панели;
- `rate_limited` / insufficient_quota → пополни баланс OpenAI или подними тариф ключа;
- таймауты/5xx → инцидент на стороне OpenAI (status.openai.com); клиенты получают
  fallback-ответы, ничего делать не надо — алерт утихнет сам (cooldown 15 мин).

## «Telegram / Instagram / WhatsApp error» (channel_failures)

- `provider_auth_error` → токен протух: Telegram — новый токен у BotFather;
  Meta — перевыпусти Page Access Token, проверь права; введи в панель, кнопка «Проверить»;
- Telegram «chat not found» → менеджер не нажал Start у бота / неверный chatId;
- 429 → платформа сама ретраит с backoff; ничего не делать.

## «Bitrix24 error» (crm_failures)

- **Лид НЕ потерян** — он в панели (Лиды); CRM-пуш упал отдельно;
- `provider_auth_error` → вебхук отозван/нет права crm.lead.add → новый входящий вебхук;
- после починки: горячих лидов за период передать вручную (или дождаться новых).

## «Dead-letter > 0» (critical)

1. `GET /api/admin/queue` → `deadLetter[].last_error` + `kind` события `queue.dead_letter`;
2. `provider_auth_error` → почини токен (выше); `provider_timeout`/5xx → провайдер лежал;
3. Сообщение клиента при inbound-dead-letter потеряно для ответа — если критично,
   ответь вручную из канала; после починки новые сообщения пойдут штатно;
4. Старые dead-letter вычистит `npm run retention:cleanup -- --yes` (30 дней) — не раньше разбора.

## «Данные» (потеря/повреждение)

СТОП. Ничего не перезаписывать. docs/POSTGRES_BACKUP.md: сначала backup текущего
состояния, потом restore drill на копии, потом восстановление с явным подтверждением.
`SECRETS_ENCRYPTION_KEY` — из vault.

## Эскалация

Не решилось за 30 минут → пауза компании (мягкий skip вебхуков), сообщение клиенту
«технические работы, сообщения сохраняются», разбор без спешки. Полный rollback-план:
PILOT_LAUNCH_KIT.md §5.
