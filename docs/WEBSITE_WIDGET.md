# Website AI widget

A small chat widget the client pastes onto their site. It opens a chat, sends
messages to the backend **scoped to that company by slug**, and shows the company's
AI-manager reply inline. Leads are created with `channel = website`.

## Embed code

```html
<script src="https://your-domain.com/widget.js" data-company="default"></script>
```

Replace `your-domain.com` with your `PUBLIC_BASE_URL` host and `default` with the
company **slug**. In the panel: **Каналы → Сайт-виджет** shows the exact snippet for
the selected company with a **Скопировать код** button and a **Тест на этой странице**
button.

### Options (data-attributes)

| Attribute | Default | Meaning |
| --- | --- | --- |
| `data-company` | — (required) | company slug |
| `data-base` | script origin | backend origin if different from where widget.js is served |
| `data-theme` | `light` | `light` or `dark` |
| `data-position` | `right` | `right` or `left` |
| `data-title` | `Чат с AI-менеджером` | header title |
| `data-accent` | `#d8a84f` | accent colour |

```html
<script src="https://your-domain.com/widget.js"
        data-company="school-7" data-theme="dark" data-position="left"
        data-title="Спросите про школу"></script>
```

## How it works

- The widget renders inside a **Shadow DOM**, so the host site's CSS can't break it
  and the widget's CSS can't leak out.
- Each visitor gets a persistent `session_id` (localStorage) → one conversation.
- On send it POSTs to `POST {base}/webhooks/{slug}/website` with
  `{ text, session_id }`. The endpoint is **CORS-enabled** (so it works cross-origin
  from the client's domain) and **IP rate-limited**.
- Processing is **synchronous**: the AI reply (using the company's AI context/OpenAI
  key or the fallback) is returned in the HTTP response and shown in the chat. A lead
  + CRM/Telegram notifications are created exactly like other channels.

## Security / isolation

- The widget can only reach the company named in its `data-company` slug. There is no
  way to read another tenant's data through it.
- No secrets are exposed: the endpoint returns only `{ ok, reply, leadCreated }`.
- Spam protection: per-IP rate limit (`RATE_LIMIT_*`), 2000-char message cap, and
  per-`session_id` dedup by optional `message_id`. For high-traffic sites, lower
  `RATE_LIMIT_MAX` or rate-limit at the reverse proxy.

## Test

- In the panel: **Каналы → Сайт-виджет → Тест на этой странице** mounts the widget for
  the selected company against the current backend and opens it. Type a message and
  confirm a reply.
- Or open any HTML page, paste the snippet (pointing `data-base` at your backend), and
  chat.

## API (for custom integrations)

```
POST {base}/webhooks/{slug}/website
Content-Type: application/json
{ "text": "Сколько стоит?", "session_id": "abc123", "user_name": "Гость" }

200 -> { "ok": true, "reply": "…", "leadCreated": false }
```
`OPTIONS` on the same path returns `204` with CORS headers (preflight).
