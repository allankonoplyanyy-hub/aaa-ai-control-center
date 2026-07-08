# Public HTTPS / domain setup

Telegram, Instagram and WhatsApp will **only** deliver webhooks to a public **HTTPS**
URL with a valid certificate. `ngrok` is fine for a quick test, but for a real pilot
use a stable domain. The website widget also needs the backend reachable over HTTPS
from the client's site.

## `PUBLIC_BASE_URL` — the one setting that matters

Set `PUBLIC_BASE_URL` to the **externally reachable HTTPS origin** of the backend
(no trailing slash):

```
PUBLIC_BASE_URL=https://api.yourbrand.kz
```

Everything derives from it: per-company webhook URLs
(`https://api.yourbrand.kz/webhooks/<slug>/{telegram|website|generic|instagram|whatsapp}`),
the widget embed snippet, and the "Webhook URLs" panel. After changing it, **re-run
"Установить webhook"** for each Telegram company so Telegram points at the new URL.

## Hosting options

### A) VPS + nginx + SSL (full control — recommended for production)
1. VPS (Ubuntu) with Node 18+ and PostgreSQL (or managed PG).
2. Run backend on `127.0.0.1:4310` and the worker as a separate process (systemd
   units, or `pm2`).
3. nginx reverse proxy + Let's Encrypt:
   ```nginx
   server {
     server_name api.yourbrand.kz;
     location / { proxy_pass http://127.0.0.1:4310; proxy_set_header Host $host;
                  proxy_set_header X-Forwarded-For $remote_addr; }
   }
   ```
   `sudo certbot --nginx -d api.yourbrand.kz` issues + auto-renews the cert.
4. Set `PUBLIC_BASE_URL=https://api.yourbrand.kz`, `TRUST_PROXY=true`.

### B) Render / Railway / Fly.io (managed, fastest)
- Deploy the backend as a **web service** and the worker as a **separate worker/
  background service** (same repo, command `node src/worker.js`). Both share the same
  `DATABASE_URL`.
- Add managed PostgreSQL.
- Platform gives you `https://<app>.onrender.com` (or custom domain) with TLS →
  set `PUBLIC_BASE_URL` to it.

### C) Cloudflare Tunnel (no open ports, good for a VPS/home server)
- `cloudflared tunnel` maps `https://api.yourbrand.kz` → `http://localhost:4310`.
- TLS handled by Cloudflare. Set `PUBLIC_BASE_URL` to the tunnel hostname.

### D) Vercel for frontend only, backend separate
- Vercel/static host serves the marketing site / landing.
- The **backend (this app) must run elsewhere** (A/B/C) — it is a long-running Node
  server + worker + Postgres, not serverless functions. Point the widget's
  `data-base` and all webhooks at the backend origin, not Vercel.

## Webhook URL production checklist

- [ ] `PUBLIC_BASE_URL` is `https://…` with a valid cert (no self-signed).
- [ ] Backend and worker both running; `GET /health` returns ok over HTTPS.
- [ ] Per-company webhook URLs are the HTTPS ones (panel → Каналы → Webhook URLs).
- [ ] **Telegram:** panel → "Telegram-бот компании" → **Установить webhook**, then
      **Проверить** shows `webhook совпадает` and no `last error`.
- [ ] **Meta (IG/WA):** set the callback URL + verify token in the Meta app; signature
      verification uses the company's `metaAppSecret`.
- [ ] **Website widget:** embed snippet uses the HTTPS domain; a test message returns a
      reply (CORS is enabled on `/webhooks/:slug/website`).
- [ ] `TRUST_PROXY=true` only if behind a trusted reverse proxy.
- [ ] `REQUIRE_WEBHOOK_SIGNATURE=true` once real channel secrets are in place.
