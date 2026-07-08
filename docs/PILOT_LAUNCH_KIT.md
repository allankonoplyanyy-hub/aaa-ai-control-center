# Pilot Launch Kit — запуск 24h пилота (Phase 10)

Один документ-шлюз: пройди сверху вниз перед каждым пилотом. Детали — по
ссылкам на профильные доки.

## 1. Предполётный чеклист (за день до пилота)

- [ ] `npm run test:all` — check + unit + smoke зелёные
- [ ] `npm run load:100` — PASS (docs/LOAD_TESTING_100_COMPANIES.md)
- [ ] `GET /api/admin/production-check` — все `required` ✔ (см. п.2–4)
- [ ] `GET /api/admin/health` — status `ok`, worker жив
- [ ] `npm run cleanup:loadtest` — lt-компаний нет
- [ ] Backup свежий: `npm run backup:postgres`; `SECRETS_ENCRYPTION_KEY` в vault (docs/DATA_SAFETY.md)
- [ ] Панель: Dashboard без critical-алертов, Здоровье клиента — интеграции ok

## 2. ENV (production, полный список в .env.example)

| Переменная | Требование |
|---|---|
| `NODE_ENV` | `production` |
| `PUBLIC_BASE_URL` | публичный **https://** домен (Meta/Telegram требуют HTTPS) |
| `DATABASE_URL` | Postgres; `STORAGE_MODE`/`QUEUE_MODE` подхватятся сами |
| `SESSION_SECRET` | длинный случайный; подпись сессий |
| `WEBHOOK_SECRET` | аварийный admin-доступ; хранить как пароль |
| `SECRETS_ENCRYPTION_KEY` | 32 байта; **бэкапить отдельно от БД** |
| `WEBHOOK_VERIFY_TOKEN` | уникальный (не дефолтный!) |
| `REQUIRE_WEBHOOK_SIGNATURE` | `true` — строгий режим вебхуков |
| `TRUST_PROXY` | `true` только за nginx |

Домен/HTTPS: deploy/nginx-aaa-ai.conf + docs/DOMAIN_HTTPS_SETUP.md.
Процессы: web (`npm start`) + **отдельный** worker (`npm run worker`) — deploy/*.service.

## 3. Интеграции клиента (по каналам)

- **OpenAI**: ключ компании в панели → Каналы; **проверь баланс на platform.openai.com** —
  при исчерпании бот уйдёт в fallback (алерт `openai_unavailable`). Лимиты плана: docs/COMPANY_LIMITS.md.
- **Telegram**: токен + managerChatId → «Сохранить и установить webhook» → «Отправить тест».
  Живой тест: написать боту с телефона, увидеть ответ + лид в панели. docs/TELEGRAM_FIRST_CHANNEL.md.
- **Instagram**: Meta-режим — pageAccessToken/pageId/metaAppSecret/verifyToken, webhook
  `/webhooks/<slug>/instagram`, кнопка «Проверить настройки». docs/INSTAGRAM_META_SETUP.md.
- **WhatsApp**: Cloud API token + phoneNumberId (или провайдер replyUrl+token).
- **Bitrix24**: входящий вебхук `crm.lead.add` → URL в панель → тест-лид из AI Lab → карточка в CRM.
- **Widget**: сниппет из панели → на сайт клиента; providerWebhookSecret задан.

Статус всего: панель → Здоровье → Интеграции, или `GET /api/companies/:id/integrations/health`.

## 4. Мониторинг во время пилота

- Панель → Dashboard: сводка + алерты (обновлять раз в час минимум).
- `GET /api/admin/health` — можно дергать curl'ом/uptime-роботом.
- Что-то пошло не так → docs/INCIDENT_RESPONSE.md.

## 5. Rollback / аварийный план

1. **Бот отвечает плохо** → панель → Здоровье → «Пауза» компании (вебхуки мягко
   пропускаются, ничего не ломается у провайдера) → чинишь промт/базу → «Возобновить».
2. **Платформа деградировала** → останови worker (`systemctl stop aaa-ai-worker`) —
   вебхуки продолжают приниматься в очередь; почини; запусти worker — очередь догонится.
3. **Катастрофа с данными** → restore drill: docs/POSTGRES_BACKUP.md (сначала backup
   текущего состояния, restore только с явным подтверждением).
4. **Клиент выходит** → Экспорт данных из панели → soft delete (docs/TENANT_LIFECYCLE.md).

## 6. Критерий успеха 24h пилота

- AI ответил на ≥ 95% входящих (события `inbound.processed` vs `inbound.skipped`);
- 0 dead-letter (или все разобраны по INCIDENT_RESPONSE);
- лиды с телефонами дошли до CRM/Telegram менеджера;
- клиент видит ценность → предложить план внедрения (docs/COMMERCIAL_PACK.md).
