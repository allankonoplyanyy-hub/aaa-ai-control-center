/**
 * Per-company Telegram Bot API management (multi-tenant).
 *
 * Each call takes the company's own bot token and targets that company's
 * webhook URL (/webhooks/<slug>/telegram). The token is never returned to the
 * client and never logged here; only sanitized results leave this module.
 */
import { config } from "../config.js";
import { providerCall } from "./providerHttp.js";

const TIMEOUT = 10_000;

/** The public webhook URL Telegram should POST updates to for this company. */
export function telegramWebhookUrl(slug) {
  return `${config.publicBaseUrl.replace(/\/$/, "")}/webhooks/${slug}/telegram`;
}

/**
 * Bot API call through the unified provider client: timeout + 1 retry for
 * transient failures, no retry on 4xx (bad token), token never logged. Network
 * failures still throw (the admin routes catch and answer 502) — Telegram's own
 * ok:false replies come back in the body for a human-readable description.
 */
async function callBotApi(token, method, body) {
  const r = await providerCall({
    provider: "telegram",
    url: `https://api.telegram.org/bot${token}/${method}`,
    options: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) },
    timeoutMs: TIMEOUT,
    retries: 1
  });
  if (!r.ok && r.retryable) {
    throw Object.assign(new Error(r.reason), { statusCode: r.statusCode, errorKind: r.errorKind });
  }
  return r.data || {};
}

/** Register this company's webhook with Telegram, using its own token + secret. */
export async function setTelegramWebhook({ token, slug, secret }) {
  const url = telegramWebhookUrl(slug);
  const data = await callBotApi(token, "setWebhook", {
    url,
    secret_token: secret || undefined,
    allowed_updates: ["message"],
    drop_pending_updates: false
  });
  return { ok: Boolean(data.ok), url, hasSecret: Boolean(secret), description: data.description || "" };
}

/** Current webhook state for this company's bot (no token echoed back). */
export async function getTelegramWebhookInfo({ token }) {
  const data = await callBotApi(token, "getWebhookInfo", {});
  const r = data.result || {};
  return {
    ok: Boolean(data.ok),
    url: r.url || "",
    pendingUpdateCount: r.pending_update_count || 0,
    lastErrorMessage: r.last_error_message || "",
    description: data.description || ""
  };
}

/** Send a test message to a chat (defaults to the company's manager chat). */
export async function sendTelegramTest({ token, chatId, text }) {
  const data = await callBotApi(token, "sendMessage", {
    chat_id: chatId,
    text: text || "AAA AI: тестовое сообщение. Бот компании подключён и отвечает.",
    disable_web_page_preview: true
  });
  return { sent: Boolean(data.ok), description: data.description || "" };
}
