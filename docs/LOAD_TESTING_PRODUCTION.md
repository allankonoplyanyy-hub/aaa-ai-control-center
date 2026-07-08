# Нагрузочная проверка на боевом сервере (VPS)

Как безопасно проверить, что AAA AI держит нагрузку на реальном VPS, **не навредив
клиентам, хостингу и чужим сервисам**. Локальное доказательство на 100 компаний уже
есть — см. [LOAD_TESTING_100_COMPANIES.md](LOAD_TESTING_100_COMPANIES.md). Этот
документ — про перенос той же проверки на staging/production-инфраструктуру.

> TL;DR: тестируем на **staging-VPS с отдельной базой и demo-AI**, компаниями `lt-*`,
> затем `npm run cleanup:loadtest`. Никогда — на живом клиентском инстансе с реальными
> токенами.

---

## 1. Что проверяем

| Метрика | Инструмент | Цель |
|---|---|---|
| 100 компаний создаются и изолированы | `npm run load:100` | все `lt-*` видят только свои данные |
| 300+ сообщений принято и обработано | `load:100` (3 msg × 100) | 300/300, очередь пуста после drain |
| Webhook ACK latency | отчёт скрипта (p50/p90/p99) | **p95 < 1 сек** (Meta/Telegram не таймаутят) |
| Queue / worker | Production → «Очередь и worker» в админке | backlog разбирается, worker «жив» |
| Dead-letter | админка + отчёт скрипта | **0** |
| Ошибки AI | demo-режим (ошибок быть не должно); live — отдельно | нет необработанных исключений |
| Ошибки каналов | health-summary компании | нет `critical` |
| Usage / rate-limits | per-company limits | лимит срабатывает под нагрузкой (не «течёт») |

## 2. Что НЕЛЬЗЯ делать

- ❌ Не запускать агрессивный DDoS / flood-тест без письменного разрешения хостинга —
  это нарушение AUP и может привести к блокировке VPS.
- ❌ Не тестировать нагрузкой чужие сервисы (Meta, Telegram, OpenAI, Bitrix24) —
  используем **demo-AI** и `lt-*` webhooks, внешние API не трогаются.
- ❌ Не использовать реальные токены/секреты клиентов в нагрузочном прогоне.
- ❌ Не гонять load-test на боевой базе с реальными компаниями.

## 3. Как тестировать безопасно

1. **Отдельный staging-VPS** (или тот же VPS, но в отдельном процессе/порту и с
   отдельной базой). Общая схема боевого сервера — [BOEVOI_SERVER_SETUP.md](BOEVOI_SERVER_SETUP.md).
2. **Отдельная база**: свой `DATABASE_URL` для теста (не production). Локально —
   `npm run postgres:local`; на VPS — отдельная БД/схема.
3. **demo-AI**: не задавать `OPENAI_API_KEY` для теста → ответы генерируются
   detерминированной demo-логикой, денег и внешних вызовов нет.
4. **Test companies**: скрипт сам создаёт `lt-1…lt-N` — реальные компании под паттерн
   `lt-*` не подходят и защищены от удаления.
5. **Cleanup после теста**: `npm run cleanup:loadtest` (удаляет ТОЛЬКО `lt-NNNN`).

```bash
# на staging-VPS, с тестовым DATABASE_URL в окружении
npm run load:100                                       # 100 компаний × 3 сообщения
node tools/load-100-companies.mjs --companies 100 --messages 5   # 500 сообщений
npm run cleanup:loadtest                               # обязательно после прогона
```

Для «живого» webhook-стресса против уже запущенного сервера (не in-process):
`npm run load:test` (`tools/load-test-webhooks.mjs`) — бьёт по локальным/staging
webhook-эндпоинтам demo-компании. На production-домен направлять только с
разрешения и на test-компанию.

## 4. Критерии успеха

Прогон считается успешным, если:

- ✅ **ACK p95 < 1 сек** (в demo обычно десятки мс — см. эталон в 100-companies-доке);
- ✅ **dead-letter = 0**;
- ✅ **queue cleared** — backlog разобран, `oldestWaiting` пуст после drain;
- ✅ **нет утечек между компаниями** — изоляция маркеров и лидов (проверяет скрипт);
- ✅ **health = ok/degraded**, без `critical`;
- ✅ метрики bounded (компании ≤ 500, роуты ≤ 200 в снапшоте).

Если что-то красное — смотри dead-letter в Production-разделе админки и
[INTEGRATIONS_RELIABILITY.md](INTEGRATIONS_RELIABILITY.md) / [OBSERVABILITY.md](OBSERVABILITY.md).

## 5. Что сознательно вне этого теста

- Реальные латентности OpenAI/Meta/Telegram (узкое место — латентность модели, не
  платформа; очередь сглаживает).
- Мульти-инстанс (in-memory rate-limit/метрики per-process — см. roadmap).
- Долгая деградация (часы) — для этого пилот + алерты.
- Реальная защита от DDoS на уровне сети — см. [DDOS_SECURITY_HARDENING.md](DDOS_SECURITY_HARDENING.md).

---

Связанные документы: [PRODUCTION_100_COMPANIES.md](PRODUCTION_100_COMPANIES.md) ·
[PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md) · [PILOT_CHECKLIST.md](PILOT_CHECKLIST.md)
