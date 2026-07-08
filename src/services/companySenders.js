/**
 * Real per-company outbound senders. Each takes the company's resolved runtime
 * config (resolveCompanyRuntime) — never the global config — so every company
 * talks to its own OpenAI key, Bitrix24 portal, Telegram bot and channel provider.
 *
 * Phase 6 reliability contract (providerHttp.js):
 *  - RETRYABLE failures (network, timeout, 408/429/5xx) THROW, so the durable
 *    queue retries with backoff and dead-letters after maxAttempts;
 *  - TERMINAL failures (400/401/403/404/422 — bad token/config/payload) RETURN
 *    { sent:false, error, errorKind, retryable:false }: one event + one alert,
 *    no retry storm;
 *  - "not configured" RETURNS { sent:false, skipped:true, reason } without any
 *    network call.
 * Legacy fields (sent/status/reason/error) are preserved for the worker + tests.
 */
import { config } from "../config.js";
import { withRetry } from "../utils/retry.js";
import { fetchWithTimeout } from "../utils/retry.js";
import { providerCall, throwIfRetryable } from "./providerHttp.js";
import { parseAiContract } from "../ai/contract.js";

const TIMEOUT = config.queue.timeoutMs;

/** Unified skipped result (no network call was made). */
function skipped(provider, reason) {
  return { ok: true, sent: false, skipped: true, provider, reason };
}

/** Unified terminal failure (non-retryable; caller records event + alert). */
function failed(provider, r) {
  return {
    ok: false,
    sent: false,
    skipped: false,
    provider,
    reason: r.reason,
    error: r.reason, // legacy field consumed by worker/outbound.js
    statusCode: r.statusCode,
    errorKind: r.errorKind,
    retryable: false
  };
}

/**
 * Call OpenAI with the company's key/model. Returns a parsed contract + token
 * usage. THROWS on failure (processInbound catches -> deterministic fallback +
 * `openai_unavailable` alert); the thrown error carries a stable `errorKind`
 * (rate_limited / provider_auth_error / validation_error / openai_error).
 */
export async function callCompanyOpenAi({ apiKey, model, systemPrompt, history = [], text }) {
  const body = {
    model: model || "gpt-4o-mini",
    temperature: config.openai.temperature,
    max_tokens: config.openai.maxTokens,
    response_format: { type: "json_object" },
    messages: [{ role: "system", content: systemPrompt }, ...history, { role: "user", content: text }]
  };

  const result = await providerCall({
    provider: "openai",
    url: "https://api.openai.com/v1/chat/completions",
    options: { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` }, body: JSON.stringify(body) },
    timeoutMs: config.openai.timeoutMs,
    retries: config.openai.maxRetries,
    baseDelayMs: 700
  });
  if (!result.ok) {
    throw Object.assign(new Error(result.reason), { statusCode: result.statusCode, errorKind: result.errorKind, retryable: result.retryable });
  }

  const data = result.data;
  const content = data.choices?.[0]?.message?.content || "";
  const usage = data.usage || {};
  const contract = parseAiContract(content, text);
  return { reply: contract.reply, contract, tokensIn: usage.prompt_tokens || 0, tokensOut: usage.completion_tokens || 0 };
}

/** Create a Bitrix24 lead via the company's inbound webhook (crm.lead.add). */
export async function sendBitrix24(runtime, lead) {
  const url = runtime["bitrix24.webhookUrl"];
  if (!url) return skipped("bitrix24", "bitrix24_not_configured");
  if ((lead.leadScore || 0) < (Number(runtime["bitrix24.minLeadScore"]) || 0)) {
    return skipped("bitrix24", "below_min_score");
  }
  const endpoint = `${url.replace(/\/$/, "")}/crm.lead.add.json`;
  const fields = {
    TITLE: `AI-заявка [${lead.leadStatus || "?"}/${lead.leadScore}]: ${lead.interest || lead.businessNiche || lead.channel}`,
    NAME: lead.name || "Клиент",
    PHONE: lead.phone ? [{ VALUE: lead.phone, VALUE_TYPE: "WORK" }] : [],
    COMMENTS: [
      `Канал: ${lead.channel}`,
      `Ниша: ${lead.businessNiche || "-"}`,
      `Интерес: ${lead.interest || "-"}`,
      `Lead score: ${lead.leadScore} (${lead.leadStatus || "-"})`,
      `Резюме AI: ${lead.managerSummary || "-"}`
    ].join("\n"),
    SOURCE_ID: "WEB",
    SOURCE_DESCRIPTION: `AAA AI / ${lead.channel}`,
    ...(runtime["bitrix24.assignedById"] ? { ASSIGNED_BY_ID: runtime["bitrix24.assignedById"] } : {})
  };

  const r = throwIfRetryable(
    await providerCall({
      provider: "bitrix24",
      url: endpoint,
      options: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields, params: { REGISTER_SONET_EVENT: "Y" } }) },
      timeoutMs: TIMEOUT
    })
  );
  if (!r.ok) return failed("bitrix24", r);
  // Bitrix24 returns the created lead id in `result`.
  return { ok: true, sent: true, provider: "bitrix24", status: r.statusCode, statusCode: r.statusCode, externalId: String(r.data?.result ?? "") };
}

/** Notify the company's Telegram manager (plain text — no markup injection). */
export async function sendTelegram(runtime, lead) {
  const botToken = runtime["telegram.botToken"];
  const chatId = runtime["telegram.managerChatId"];
  if (!botToken || !chatId) return skipped("telegram", "telegram_not_configured");
  const text = [
    `Новая AI-заявка (${lead.leadStatus || "?"}, score ${lead.leadScore})`,
    "",
    `Канал: ${lead.channel}`,
    `Имя: ${lead.name || "-"}`,
    `Телефон: ${lead.phone || "-"}`,
    `Ниша: ${lead.businessNiche || "-"}`,
    `Интерес: ${lead.interest || "-"}`,
    "",
    `Резюме: ${lead.managerSummary || "-"}`
  ].join("\n");

  const r = throwIfRetryable(
    await providerCall({
      provider: "telegram",
      url: `https://api.telegram.org/bot${botToken}/sendMessage`,
      options: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }) },
      timeoutMs: TIMEOUT
    })
  );
  if (!r.ok) return failed("telegram", r);
  // Telegram can answer HTTP 200 with ok:false (e.g. chat not found) — terminal.
  if (r.data?.ok === false) {
    return failed("telegram", { reason: `telegram: ${String(r.data.description || "bot api error").slice(0, 160)}`, statusCode: r.statusCode, errorKind: "provider_auth_error" });
  }
  return { ok: true, sent: true, provider: "telegram", status: r.statusCode, statusCode: r.statusCode, externalId: String(r.data?.result?.message_id ?? "") };
}

/** Send the AI reply back to the channel using the company's provider config. */
export async function sendChannelReply(runtime, { channel, externalUserId, text }) {
  if (channel === "telegram") {
    const token = runtime["telegram.botToken"];
    if (!token) return skipped("telegram", "telegram_bot_not_configured");
    return postProvider("telegram", `https://api.telegram.org/bot${token}/sendMessage`, "", { chat_id: externalUserId, text, disable_web_page_preview: true });
  }
  if (channel === "instagram") {
    // Native Meta mode: send via Graph API with the company's page access token.
    if ((runtime["instagram.mode"] || "provider") === "meta") {
      const token = runtime["instagram.pageAccessToken"];
      const pageId = runtime["instagram.pageId"] || runtime["instagram.instagramBusinessAccountId"];
      if (!token || !pageId) return skipped("instagram", "instagram_meta_not_configured");
      const url = `https://graph.facebook.com/${config.channels.whatsapp.graphApiVersion}/${pageId}/messages`;
      return postProvider("instagram", url, token, { recipient: { id: externalUserId }, message: { text }, messaging_type: "RESPONSE" });
    }
    // Provider mode (back-compatible): external reply URL + provider token.
    const url = runtime["instagram.replyUrl"];
    if (!url) return skipped("instagram", "instagram_no_reply_url");
    return postProvider("instagram", url, runtime["instagram.token"], { recipient_id: externalUserId, text, channel });
  }
  if (channel === "whatsapp") {
    if (runtime["whatsapp.replyUrl"]) {
      return postProvider("whatsapp", runtime["whatsapp.replyUrl"], runtime["whatsapp.token"], { recipient_id: externalUserId, phone: externalUserId, text, channel });
    }
    if (runtime["whatsapp.cloudAccessToken"] && runtime["whatsapp.phoneNumberId"]) {
      const url = `https://graph.facebook.com/${config.channels.whatsapp.graphApiVersion}/${runtime["whatsapp.phoneNumberId"]}/messages`;
      return postProvider("whatsapp", url, runtime["whatsapp.cloudAccessToken"], { messaging_product: "whatsapp", to: externalUserId, type: "text", text: { body: text } });
    }
    return skipped("whatsapp", "whatsapp_not_configured");
  }
  return skipped(channel || "channel", "no_channel_target");
}

async function postProvider(provider, url, token, payload) {
  const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const r = throwIfRetryable(
    await providerCall({
      provider,
      url,
      options: { method: "POST", headers, body: JSON.stringify(payload) },
      timeoutMs: TIMEOUT
    })
  );
  if (!r.ok) return failed(provider, r);
  return { ok: true, sent: true, provider, status: r.statusCode, statusCode: r.statusCode, externalId: String(r.data?.message_id || r.data?.messages?.[0]?.id || r.data?.result?.message_id || "") };
}

// Re-exported for callers that still need the raw helpers (kept for back-compat).
export { fetchWithTimeout, withRetry };
