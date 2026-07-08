# Data Safety (Phase 7)

Правила, которые защищают данные клиентов: backup/restore, retention, экспорт,
и что *невозможно* сделать случайно.

## Гарантии «нельзя случайно»

- **Hard delete клиента через API невозможен**: `DELETE ... force=true` работает
  только для load-test компаний (`lt-*`); обычная компания даже с force → 403.
- Любое удаление требует `?confirm=<slug>` (400 без него) и роли platform admin.
- Обычное удаление — **soft delete**: данные (лиды, переписки, секреты, usage)
  остаются, компания скрывается из списков и перестаёт принимать сообщения;
  восстановление — одним запросом статуса.
- `archived`/`soft_deleted` — read-only: запись в настройки/знания → 409.
- Секреты не покидают сервер: не в export, не в логи (redaction, Phase 5), не в
  события, не в API-ответы (только `isSet`).

## Backup / Restore

```powershell
npm run backup:postgres     # = postgres:backup; .backups/aaa-backup-<ts>.sql, retention 10
npm run restore:postgres    # = postgres:restore; интерактивный, с подтверждением
```

Полная процедура, включая restore drill — `docs/POSTGRES_BACKUP.md`. Ключевые
правила:

1. **`SECRETS_ENCRYPTION_KEY` хранится ОТДЕЛЬНО от бэкапов** (vault/менеджер
   секретов). Дамп содержит секреты только в зашифрованном виде — без ключа они
   невосстановимы; с ключом внутри бэкапа шифрование бессмысленно.
2. Restore никогда не выполняется в живую базу без явного подтверждения — скрипт
   restore-postgres.ps1 интерактивен; перед restore сделай свежий backup текущей БД.
3. Production check (`GET /api/admin/production-check`) следит за бэкапами:
   `backup_present` (required) и `backup_fresh` (< 7 дней; warning).

## Retention

```bash
npm run retention:cleanup                    # DRY-RUN: показывает, что удалит
npm run retention:cleanup -- --yes           # выполнить
npm run retention:cleanup -- --events-days 120 --jobs-days 45 --yes
```

Политика по умолчанию:

| Данные | Окно | Примечание |
|---|---|---|
| events | 90 дней | операционная лента, безопасно чистить |
| completed/dead_letter jobs | 30 дней | очередь не должна копить историю |
| **audit logs** | **не чистятся** | комплаенс: держим дольше всего |
| leads / conversations / messages / knowledge / secrets | не трогаются | данные клиента |
| load-test компании (`lt-*`) | `npm run cleanup:loadtest` | отдельный инструмент |

Каждый выполненный cleanup пишет audit-запись `retention.cleanup` с числами.

## Экспорт клиенту

`GET /api/companies/:id/export` — см. docs/TENANT_LIFECYCLE.md. Используй перед
завершением договора: отдать клиенту его данные + затем soft delete.

## Чек-лист перед пилотом (data safety)

- [ ] `npm run backup:postgres` выполнен, файл в `.backups/`
- [ ] `SECRETS_ENCRYPTION_KEY` сохранён в отдельном хранилище
- [ ] production-check: `backup_present` ✔, `backup_fresh` ✔, `no_loadtest_companies` ✔
- [ ] restore drill пройден хотя бы раз на тестовой БД (POSTGRES_BACKUP.md)
- [ ] retention-план согласован (90/30 дней по умолчанию)
