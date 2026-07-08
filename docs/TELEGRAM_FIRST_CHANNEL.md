# Telegram as the first real channel

This guide connects one company to Telegram Bot API before Instagram/WhatsApp.
Telegram is the fastest first live channel because it needs only a bot token, a public HTTPS URL, and one webhook URL.

## 1. Create a Telegram bot

1. Open Telegram and message `@BotFather`.
2. Run `/newbot`.
3. Choose bot name and username.
4. Copy the bot token. It looks like `123456789:ABC...`.

Keep the token secret. In AAA AI it goes into the selected company's settings:

- `telegram.botToken` - BotFather token.
- `telegram.webhookSecret` - optional but recommended. Any long random string.
- `channels.autoSendReplies` - turn on when you want AI replies to be sent back to the user.

`telegram.managerChatId` is only for manager notifications. It is not required for replying to the client.

## 2. Public URL

Telegram must call a public HTTPS URL. Localhost will not work directly.

For a local pilot use a tunnel, for example:

```powershell
ngrok http 4310
```

Then set the public base URL in Admin settings / environment, for example:

```text
PUBLIC_BASE_URL=https://your-tunnel.ngrok-free.app
```

Your company webhook URL will be:

```text
https://your-tunnel.ngrok-free.app/webhooks/<company-slug>/telegram
```

The panel shows this URL in `Каналы -> Webhook-адреса этой компании`.

## 3. Register Telegram webhook

Replace values and run in browser or PowerShell:

```powershell
$botToken = "123456789:ABC..."
$url = "https://your-tunnel.ngrok-free.app/webhooks/<company-slug>/telegram"
$secret = "your-long-random-secret"
Invoke-RestMethod -Uri "https://api.telegram.org/bot$botToken/setWebhook" -Method Post -Body @{ url=$url; secret_token=$secret }
```

If you do not use `telegram.webhookSecret`, omit `secret_token`, but for a real pilot it is better to use it.

## 4. Local dry webhook test without Telegram

With the stack running on `4310`, send a Telegram-like update directly:

```powershell
$body = @{
  update_id = 1001
  message = @{
    message_id = 77
    date = [int][double]::Parse((Get-Date -UFormat %s))
    chat = @{ id = 555111; type = "private" }
    from = @{ id = 555111; first_name = "Alex"; last_name = "Pilot" }
    text = "Привет, сколько стоит AI-менеджер?"
  }
} | ConvertTo-Json -Depth 8

Invoke-RestMethod `
  -Uri "http://localhost:4310/webhooks/<company-slug>/telegram" `
  -Method Post `
  -ContentType "application/json" `
  -Body $body
```

Expected response:

```json
{ "ok": true, "channel": "telegram", "accepted": 1, "duplicates": 0 }
```

Then check:

- `Production -> Очередь и worker`: queue drains, dead-letter is 0.
- `Лиды`: hot lead appears if the user sent a phone/contact intent.
- `Логи`: `webhook.received`, `inbound.processed`, and optionally `channel.reply.sent/skipped`.

## 5. First live pilot checklist

1. Create company in AAA AI.
2. Fill AI context and test in AI Lab.
3. Save `telegram.botToken`.
4. Save `telegram.webhookSecret`.
5. Enable `channels.autoSendReplies`.
6. Start stack with public HTTPS `PUBLIC_BASE_URL`.
7. Register webhook via `setWebhook`.
8. Send a real message to the Telegram bot.
9. Confirm AI reply arrives in Telegram.
10. Confirm lead/event appears in the panel.

If replies do not arrive, check `Production -> Очередь и worker`. Telegram API failures will retry and then appear in dead-letter diagnostics.
