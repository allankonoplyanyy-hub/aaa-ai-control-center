# Instagram Direct live setup for AAA AI

Цель: подключить Instagram Direct к AAA AI Control Center так, чтобы входящие DM попадали в платформу, AI отвечал, лиды сохранялись, а менеджер видел события в админке.

## Что должно быть до подключения

- Публичный HTTPS-домен для backend, например `https://api.aaa-ai.kz`.
- Запущенный backend + worker + Postgres.
- Компания создана в AAA AI Control Center, известен `company.slug`.
- Instagram аккаунт переведен в Professional/Business.
- Instagram аккаунт привязан к Facebook Page.
- Meta Developer App создана в Meta for Developers.
- Есть OpenAI API key у компании или fallback-логика включена.

## URL для Meta webhook

Формат:

```text
https://YOUR_DOMAIN/webhooks/COMPANY_SLUG/instagram
```

Пример:

```text
https://api.aaa-ai.kz/webhooks/aaa-ai/instagram
```

Важно: без завершающего `/` в конце.

## Что указать в Meta

В Meta App настрой webhook для Instagram/Messenger messaging:

- Callback URL: `https://YOUR_DOMAIN/webhooks/COMPANY_SLUG/instagram`
- Verify Token: придумай строку и вставь такую же в AAA AI, например `aaa_ig_verify_2026`
- Webhook fields: messages / messaging events для Instagram Direct

Права, которые обычно нужны для Instagram Messaging:

- `instagram_basic`
- `instagram_manage_messages`
- `pages_show_list`
- `pages_manage_metadata`
- `pages_messaging`

Названия и требования могут отличаться по версии Graph API и режиму приложения. Для сообщений не от тестовых пользователей может понадобиться App Review.

## Что вставить в AAA AI Control Center

Открой:

```text
Company -> Channels / Instagram Native (Meta)
```

Заполни:

- Mode: `meta`
- Page Access Token: токен страницы из Meta
- Facebook Page ID: ID страницы Facebook
- Instagram Business Account ID: ID Instagram Business Account, если есть
- Verify Token: тот же, что указал в Meta webhook
- Meta App Secret: App Secret из Meta App -> Settings -> Basic
- Auto-send replies: включить

Сохрани настройки.

## Как проверить

1. В Meta нажми Verify and Save для webhook.
2. В AAA AI открой Company Health и проверь Instagram/Meta warnings.
3. Напиши в Instagram Direct с другого аккаунта.
4. Проверь:
   - событие появилось в Events;
   - conversation/message сохранились;
   - AI ответил в Instagram;
   - если клиент оставил контакт, лид появился в Leads;
   - manager notification отправился, если включен Telegram manager chat.

## Частые проблемы

### Meta не принимает webhook

Проверь:

- домен HTTPS доступен извне;
- URL точно `/webhooks/<slug>/instagram`;
- Verify Token в Meta и AAA AI совпадает;
- backend запущен;
- `PUBLIC_BASE_URL` указывает на реальный домен.

### Входящие сообщения приходят, но ответ не уходит

Проверь:

- `instagram.mode = meta`;
- `instagram.pageAccessToken` задан;
- `instagram.pageId` задан;
- токен имеет права на отправку сообщений;
- Instagram аккаунт связан с этой Facebook Page.

### Invalid signature

Проверь:

- `metaAppSecret` в AAA AI равен App Secret именно этой Meta App;
- в production `REQUIRE_WEBHOOK_SIGNATURE=1` включать только после проверки app secret.

### Работает только с тестовыми аккаунтами

Скорее всего Meta App в Development mode или не пройден App Review для нужных permissions. Добавь тестеров в Meta App Roles или проходи review.

## Минимальный live-test перед клиентом

- [ ] Домен HTTPS работает.
- [ ] `/health` отвечает `ok`.
- [ ] Meta Verify and Save проходит.
- [ ] DM из Instagram создает event/message.
- [ ] AI ответ уходит обратно в Instagram.
- [ ] Лид создается при контакте.
- [ ] Ошибки не содержат токенов.
- [ ] Company Health показывает Instagram как настроенный.

