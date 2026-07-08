# Жизненный цикл компании (Phase 7)

Статусы: `active → paused → archived → soft_deleted` (в любую сторону; hard
delete — только для load-test).

| Статус | Webhooks/Widget | API компании | В списке компаний |
|---|---|---|---|
| `active` | принимает | чтение + запись | да |
| `paused` | **200 + skipped: company_inactive** (провайдер не ретраит) | чтение + запись | да |
| `archived` | skipped | **read-only** (записи → 409, кроме смены статуса) | да |
| `soft_deleted` | skipped | read-only | **скрыта**; platform admin видит с `?includeDeleted=1` |

## Операции

**Смена статуса** — admin+ роли на компании (`soft_deleted` в обе стороны —
только platform admin):

```
POST /api/companies/:id/status  { "status": "paused" }
```

Записывает audit `company.status_changed` + событие компании; сбрасывает кэши.

**Удаление** — только platform admin, всегда с подтверждением слагом:

```
DELETE /api/companies/:id?confirm=<slug>            # SOFT: status=soft_deleted, данные целы
DELETE /api/companies/:id?confirm=<slug>&force=true # HARD: ТОЛЬКО для lt-* компаний
```

- без `confirm=<slug>` → 400;
- `force=true` для обычной компании → **403** — клиента нельзя стереть каскадом
  через API вообще (hard delete существует только для `lt-*` и в CLI
  `npm run cleanup:loadtest`);
- soft delete возвращает `restore`-подсказку; восстановление:
  `POST /api/companies/:id/status {"status":"active"}` (platform admin).

**Audit-события**: `company.status_changed`, `company.soft_deleted`,
`company.hard_deleted`, `company.exported` — всё в audit-логе с actor + ip-hash.

## Экспорт данных клиента

```
GET /api/companies/:id/export     (RBAC: viewer+ на компании)
```

Отдаёт JSON-attachment: метаданные компании, leads, conversations, messages,
events, knowledge, assistants, usage (месяц+сегодня), settings. **Секретов в
экспорте нет by construction**: значения секретных полей не читаются вовсе —
экспортируется только флаг `isSet` (см. `src/services/companyExport.js`).
Пароли/хэши пользователей не входят в экспорт в принципе. Объёмы ограничены
(leads 5000, messages 10000, events 2000).
