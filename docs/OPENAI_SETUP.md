# OpenAI setup (per company)

Each company uses **its own** OpenAI API key and model. The key is stored as a
**write-only secret** (AES-256-GCM at rest) and is never returned to the panel or
logged. If a company has no key — or OpenAI is temporarily down / over quota — the
bot falls back to the deterministic AAA AI sales manager, so it always answers.

## Where to get a key

1. Sign in at <https://platform.openai.com/>.
2. Open **API keys** → **Create new secret key**. Copy it (shown once, starts with `sk-…`).
3. Add a payment method and top up under **Billing**.

## Where to insert the key (in the panel)

1. Open the panel, select the company in the switcher.
2. Go to **Каналы** → card **OpenAI**.
3. Paste the key into **OpenAI API Key** (write-only — after saving it only shows
   "сохранён").
4. Optionally set **Модель** (default `gpt-4o-mini`).
5. **Сохранить настройки**.

The per-company readiness then shows **OpenAI настроен**; `GET /api/companies/:id/readiness`
returns `openai: true`. Without a key it stays `false` and the bot uses the fallback.

## How much to put on the test account

- `gpt-4o-mini` is cheap; **$5–$10** is plenty for piloting one company (hundreds of
  test dialogs). Start small and watch usage on the OpenAI dashboard.
- Set a **monthly budget / usage limit** in OpenAI Billing so a runaway can't drain
  the account.

## How to test (no real lead)

Use **AI Test Lab** in the panel:
1. Select the company → **AI Lab**.
2. Tick **Live (реальный OpenAI)** to use the company's real key (without it, the Lab
   uses the deterministic demo).
3. Send a message. The Lab runs the company's AI **dry-run** — shows the reply, the
   parsed contract and the lead preview, but **persists nothing** (no lead, no usage,
   no outbound). Safe for demos.

To test the full live path (lead saved, Telegram/CRM fired), send a real message
through the channel or the website widget.

## What "configured / not configured" means

| Signal | Where |
| --- | --- |
| `openai: true/false` | `GET /api/companies/:id/readiness`, company card chip "AI" |
| OpenAI настроен | Каналы → OpenAI card tag |
| Platform view | Production checklist → "OpenAI настроен хотя бы у одной компании" |

## Errors & fallback (quota exceeded, key invalid)

- On any OpenAI failure the worker logs `openai.fallback_demo` and answers with the
  deterministic AAA AI manager — the client still gets a useful reply.
- **Errors never include the key.** `callCompanyOpenAi` surfaces only `OpenAI <status>`
  (e.g. `OpenAI 429`) plus a truncated body; the logger additionally redacts any
  `sk-…`/`Bearer …` patterns.
- **`429 / quota exceeded`** → top up Billing or raise the usage limit; check you're
  not over the org's rate limit. The bot keeps working on fallback meanwhile.
- **`401`** → the key is wrong/revoked. Re-issue it and paste the new key in **Каналы → OpenAI**.
- **Timeouts** → transient; the worker retries (`OPENAI_MAX_RETRIES`) then falls back.

## Global default (optional)

A platform-wide `OPENAI_API_KEY` env exists for single-tenant/dev use, but for the
SaaS path prefer the **per-company** key so each tenant bills its own usage and stays
isolated.
