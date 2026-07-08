# Instagram Native (Meta) setup

Connect Instagram Direct **natively via Meta** — no external provider. Each company
uses its own Facebook Page, Instagram Business account, Meta App and tokens, fully
isolated. The older **provider mode** (`instagram.replyUrl` + provider token) still
works and is unchanged — switch with `instagram.mode`.

> Requires a public **HTTPS** backend (`PUBLIC_BASE_URL`). See
> [DOMAIN_HTTPS_SETUP.md](DOMAIN_HTTPS_SETUP.md).

## Step-by-step

### 1. Instagram Professional account
In the Instagram app → Settings → **Switch to Professional account** (Business).

### 2. Facebook Page linked to the Instagram account
Create or use a Facebook Page and link the Instagram Business account to it
(Page → Settings → Linked accounts → Instagram).

### 3. Meta App (developers.facebook.com)
- Create an app → type **Business**.
- Add the **Instagram** (Instagram API / Messaging) and **Webhooks** products.
- Note the **App Secret** (App → Settings → Basic) → this is `metaAppSecret`.

### 4. Webhooks
- In the app → **Webhooks** → choose **Instagram**.
- **Callback URL:** the per-company URL shown in the panel (Каналы → Instagram Native):
  `https://YOUR_DOMAIN/webhooks/<company-slug>/instagram`
- **Verify token:** any string. Put the same value in the panel's **Verify Token**
  field (or leave empty to use the global `WEBHOOK_VERIFY_TOKEN`).
- Click **Verify and Save** — Meta sends a `GET …?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`
  and AAA AI echoes the challenge if the token matches.
- **Subscribe** the Page to the `messages` field.

### 5. Permissions / tokens
- Permissions needed: `instagram_basic`, `instagram_manage_messages`,
  `pages_manage_metadata`, `pages_messaging` (names vary by API version/review stage).
- Generate a **Page Access Token** for the linked Page (Graph API Explorer or your
  app's token tool). This is `instagram.pageAccessToken`.
- Get the **Facebook Page ID** (`instagram.pageId`) and, optionally, the
  **Instagram Business Account ID** (`instagram.instagramBusinessAccountId`).

### 6. Enter into AAA AI (panel → Каналы → Instagram Native)
- **Режим:** `meta`.
- **Facebook Page ID**, **IG Business Account ID** (optional).
- **Page Access Token** (write-only secret).
- **Meta App Secret** (write-only — used to verify `X-Hub-Signature-256`).
- **Verify Token** (write-only, optional if using the global one).
- **Сохранить**, then **Проверить настройки** (validates the token via Graph), and
  **Отправить тест** (needs a recipient IGSID who messaged you within 24h).
- Enable **Авто-отправка ответов** (Каналы → behavior) so the AI replies are sent
  back through Instagram.

That's it: incoming Direct messages hit `/webhooks/<slug>/instagram`, the signature is
verified with the company's `metaAppSecret`, echoes are ignored, the message is stored
and queued, and the worker replies via the Graph API
(`POST /v…/{pageId}/messages`) using the company's page token.

## API reference (what AAA AI does)

- **Verify (GET):** `/webhooks/:slug/instagram?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`
  → echoes the challenge when the token matches the company's verify token (or the global one).
- **Inbound (POST):** `/webhooks/:slug/instagram` — `X-Hub-Signature-256` verified with
  the company's `metaAppSecret`; `entry[].messaging[]` parsed; `message.is_echo` dropped.
- **Outbound:** `POST https://graph.facebook.com/v20.0/{pageId}/messages`,
  `Authorization: Bearer <pageAccessToken>`,
  body `{ "recipient": { "id": "<IGSID>" }, "message": { "text": "…" }, "messaging_type": "RESPONSE" }`.
  Tokens are never logged or returned by any API.

## If Meta doesn't accept the webhook

- **Verification fails:** the **Verify Token** in the panel must exactly match what you
  typed in Meta. If you left the panel field empty, Meta must use the global
  `WEBHOOK_VERIFY_TOKEN`. The callback URL must be reachable over **HTTPS** with a valid
  cert (no self-signed) and contain the correct **slug**.
- **`hub.challenge` not echoed:** confirm the company exists for that slug and the URL is
  exactly `/webhooks/<slug>/instagram` (not `/instagram/`).
- **Inbound 401 (Invalid signature):** the `metaAppSecret` in the panel must equal the
  app's **App Secret**. If you intentionally run without signature checks (testing),
  leave `metaAppSecret` empty — then the signature is **not enforced**.
- **No messages arriving:** make sure the Page is **subscribed** to the `messages` field
  and the Instagram account is a **Professional/Business** account linked to that Page.
- **Outbound errors:** **Проверить настройки** validates the page token; a Graph error
  usually means an expired/short‑lived token, missing permission, or wrong Page ID.
  Use a long‑lived Page Access Token.
- **App in Development mode:** only admins/testers/roles of the app can message it until
  the app passes App Review for the messaging permissions.

## Instagram 24‑hour messaging window (important limit)

Meta's messaging policy lets you send **standard messages only within 24 hours** of the
user's last message. Outside that window, standard text sends are rejected by the Graph
API. Practical implications:

- The AI reply to an inbound Direct message is fine — it's inside the 24h window.
- You **cannot** freely re‑engage a user days later with a normal message; that requires
  approved message tags / specific use cases, which AAA AI does not send by default.
- If a delayed/queued reply fails with a window error, it will surface in
  **Production → Очередь и worker → Dead-letter** with the Graph error. Keep the worker
  healthy so replies go out promptly inside the window.
