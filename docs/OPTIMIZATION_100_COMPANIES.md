# Оптимизация под 100+ компаний

Панель уже подходит для первых пилотов и внутренней работы оператора. Ниже — честная карта того, что уже сделано, что обязательно для боевого сервера на 100 компаний и что относится к будущему масштабу.

## Уже сделано

- **Batched readiness snapshot.** `repo.readinessSnapshot()` собирает готовность по всем компаниям за 5 запросов: companies, settings, knowledge lengths, assistant counts, queue. Это заменяет прежний O(N) обход компаний с десятками операций на каждую.
- **Readiness cache.** `platformReadiness()` кэшируется на 10 секунд в памяти процесса и инвалидируется при создании компании, сохранении настроек и сохранении AI-контекста.
- **Единая логика готовности.** `deriveReadiness()` и helpers в `companyConfig.js` используются и для `/api/companies/:id/readiness`, и для `/api/admin/readiness`.
- **Companies UI использует batch list.** Раздел Companies берёт readiness всех компаний из `adminReadiness.companies.list`, показывает статусы сразу и поддерживает поиск по name/slug/plan.
- **Worker runtime / AI-context cache (done).** `src/services/companyRuntimeCache.js` кэширует per-company bundle на 45 секунд: resolved runtime config (с расшифрованными секретами), knowledge, assistants и compiled system prompt (memoized по assistant key). Раньше обработка КАЖДОГО сообщения одной компании заново читала `getCompanyById + listAssistants + listKnowledge + resolveCompanyRuntime` (~19 чтений настроек/секретов) и пересобирала промт. Теперь повторные сообщения и outbound-джобы используют кэш. Используется в `processInbound`, `outbound.js` и dry-run `aiLab`. **Инвалидация:** `invalidateCompanyCache(companyId)` вызывается из `saveCompanyConfig` (любой сейв настроек) и из write-эндпоинтов `POST /api/companies/:id/settings` и `POST /api/companies/:id/control-center`; есть `invalidateAllCompanyCache()`. Секреты живут в кэше только до TTL, никуда не логируются и не отдаются в API; ключ строго по `companyId` (нет смешивания компаний). Dry-run использует тот же кэш, но не создаёт лидов.
- **Dry-run AI Lab.** Можно проверять ответы и preview лида без создания реальных лидов, usage и outbound-событий.
- **Per-company isolation.** Настройки, знания, лиды, события и секреты разделены по company_id.
- **Write-only secrets.** Секреты не возвращаются в UI, показывается только факт, что значение задано.
- **Пагинация / bounded queries (done).** Эндпоинты leads/conversations/events/companies и `/api/admin/queue` принимают `?limit=&offset=` с безопасным default и max (через `parsePagination`). Репозитории (memory + postgres) поддерживают `offset`. Ответы не ломают существующий shape — добавлены поля `limit/offset/total`.
- **Queue / worker observability (done).** `GET /api/admin/queue` отдаёт `stats`, `lastProcessedAt`, `oldestWaitingAt`, `deadLetterCount` и список недавних dead-letter с `lastError`. `GET /api/admin/stats` — глобальные счётчики (companies/leads/messagesToday) + queue. Метод `repo.queueHealth()` реализован в обоих драйверах. В доке описано, как понять, что worker жив.
- **Baseline load test (done/улучшено).** `tools/load-test-webhooks.mjs` создаёт/использует N компаний, шлёт контролируемое число webhooks, ждёт drain и печатает Baseline summary (companies, messages, accepted, duplicates, failed, completed, dead-letter, leads created, duration, throughput) с exit code PASS/CHECK. Default порт — 4310.
- **24h pilot gate (done).** `npm run postgres:local` автоматически проверяет admin-auth (401 без секрета), encryption, durable queue, worker drain, no dead-letter, webhook→job→lead→events и rate-limit posture.

## Обязательно перед боевым запуском на 100 компаний

1. **Postgres как основной storage.** Memory/JSON подходит для разработки, но не для 100 компаний в бою.
2. **Отдельный worker-процесс.** Webhook должен быстро отдавать ACK, а AI/CRM/channel отправки должны обрабатываться async.
3. **Durable queue.** Для 100 компаний нужен Postgres queue или Redis/BullMQ, не in-memory queue.
4. **Live migrate + smoke против Postgres.** Нужно прогнать миграции, seed, test:all и ручной webhook-test на живой БД.
5. **JWT/session login для операторов.** Admin-secret годится для внутреннего dev, но не для команды операторов.
6. **Per-company rate limits.** Одна шумная компания не должна забивать очередь и лимиты OpenAI/Meta.
7. **Пагинация Leads/Events.** При росте данных нельзя грузить все лиды и события сразу.
8. **Индексы под частые запросы.** Минимум: `company_id, created_at`, `company_id, lead_status`, `company_id, external_message_id`.
9. **Backup + restore drill.** Нужен не только backup Postgres, но и проверка восстановления.
10. **Мониторинг.** Queue depth, p95 обработки, dead-letter, ошибки по провайдерам, OpenAI latency, CRM latency.

## Следующие технические улучшения

- Postgres live test, отдельный worker-процесс, пагинация Leads/Events, per-company rate limits, мониторинг (queue depth / p95 / dead-letter).
- Разделение очередей inbound/outbound и per-company concurrency limit.
- Retry/backoff с jitter для CRM/channel отправок.
- UI для audit logs с фильтром по company/action/operator.
- Bulk actions для Companies: проверить readiness, экспорт, отключить автоответы, поставить лимит.
- Usage alerts: дневной/месячный лимит сообщений по компании.

## Что не обещать клиентам сейчас

- Миллионы сообщений в день без отдельной инфраструктуры, load balancer, Redis/BullMQ, managed Postgres и горизонтального масштабирования.
- Ответ AI строго меньше 1 секунды. Реально гарантировать можно быстрый webhook ACK < 1s, а полный AI-ответ зависит от модели и провайдера.
- Полную автономность без человеческого контроля. На старте нужен оператор, который проверяет качество ответов и лидов.

## Реальная формулировка для продажи

Система готова для 24h пилотов и постепенного подключения клиентов. Для стабильной работы на 100 компаний нужен production-режим: Postgres, отдельный worker, durable queue, мониторинг, авторизация операторов и live-нагрузочный тест.
