import { config } from "../config.js";
import { saveEvent } from "../storage/json-store.js";
import { fetchWithTimeout } from "../utils/retry.js";
import { cleanText, cleanId } from "../utils/validate.js";

/**
 * Normalizes a provider payload into an array of canonical messages.
 * Meta batches multiple entries/messages per webhook call, so we always return
 * an array. Echo messages (our own outbound) and delivery/status receipts are
 * dropped here to prevent reply loops and noise.
 */
export function normalizeIncomingMessages(channel, payload) {
  if (channel === "telegram") return normalizeTelegram(payload);
  if (channel === "instagram") return normalizeInstagram(payload);
  if (channel === "whatsapp") return normalizeWhatsApp(payload);
  return [normalizeGeneric(channel, payload)];
}

// Back-compat: single-message helper (returns first or null).
export function normalizeIncomingMessage(channel, payload) {
  return normalizeIncomingMessages(channel, payload)[0] || null;
}

export async function sendChannelReply(message, reply) {
  if (!config.channels.autoSendReplies) {
    await saveEvent("reply.skipped_auto_send_disabled", {
      channel: message.channel,
      userId: message.userId
    });
    return { sent: false, reason: "AUTO_SEND_REPLIES=false" };
  }

  if (message.channel === "instagram") return sendInstagramReply(message, reply);
  if (message.channel === "whatsapp") return sendWhatsAppReply(message, reply);

  await saveEvent("reply.skipped_unknown_channel", { channel: message.channel, userId: message.userId });
  return { sent: false, reason: "unknown_channel" };
}

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

function normalizeInstagram(payload) {
  // Simple/flat provider format (Manychat, Wazzup, custom): one message.
  if (payload.message_text || payload.text) {
    return [normalizeGeneric("instagram", payload)];
  }

  const messages = [];
  for (const entry of asArray(payload.entry)) {
    for (const event of asArray(entry.messaging)) {
      if (event.message?.is_echo) continue; // our own outbound, ignore
      const senderId = event.sender?.id || event.from;
      const text = event.message?.text || event.message?.quick_reply?.payload || "";
      messages.push(
        canonical("instagram", {
          userId: senderId,
          userName: "",
          text,
          messageId: event.message?.mid || event.id,
          timestamp: event.timestamp,
          raw: event,
          messageType: event.message?.attachments ? "attachment" : "text"
        })
      );
    }
    // IG can also arrive via changes[].value.messages[] (Cloud-style).
    for (const change of asArray(entry.changes)) {
      for (const msg of asArray(change.value?.messages)) {
        messages.push(
          canonical("instagram", {
            userId: msg.from,
            userName: change.value?.contacts?.[0]?.profile?.name || "",
            text: extractWaText(msg),
            messageId: msg.id,
            timestamp: msg.timestamp,
            raw: msg,
            messageType: msg.type || "text"
          })
        );
      }
    }
  }
  return messages;
}

function normalizeWhatsApp(payload) {
  if (payload.message_text || payload.text) {
    return [normalizeGeneric("whatsapp", payload)];
  }

  const messages = [];
  for (const entry of asArray(payload.entry)) {
    for (const change of asArray(entry.changes)) {
      const value = change.value || {};
      // Delivery/read receipts have `statuses` and no `messages` вЂ” skip them.
      if (!value.messages && value.statuses) continue;
      const contactName = value.contacts?.[0]?.profile?.name || "";
      for (const msg of asArray(value.messages)) {
        messages.push(
          canonical("whatsapp", {
            userId: msg.from,
            userName: contactName,
            text: extractWaText(msg),
            messageId: msg.id,
            timestamp: msg.timestamp,
            raw: msg,
            messageType: msg.type || "text"
          })
        );
      }
    }
  }
  return messages;
}

function normalizeTelegram(payload) {
  const update = payload.message || payload.edited_message || payload.channel_post || payload.callback_query?.message;
  const callback = payload.callback_query;
  if (!update) return [];
  const chat = update.chat || {};
  const from = update.from || callback?.from || {};
  const text = update.text || update.caption || callback?.data || "";
  return [
    canonical("telegram", {
      userId: chat.id || from.id,
      userName: [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || chat.username || "",
      text,
      messageId: update.message_id || callback?.id || payload.update_id,
      timestamp: update.date,
      raw: payload,
      messageType: update.text ? "text" : callback ? "callback" : update.caption ? "caption" : "unsupported"
    })
  ];
}
function extractWaText(msg) {
  return (
    msg?.text?.body ||
    msg?.button?.text ||
    msg?.interactive?.button_reply?.title ||
    msg?.interactive?.list_reply?.title ||
    ""
  );
}

function normalizeGeneric(channel, payload) {
  return canonical(channel, {
    userId: payload.user_id || payload.userId || payload.phone,
    userName: payload.user_name || payload.userName || payload.name,
    text: payload.message_text || payload.messageText || payload.text,
    messageId: payload.message_id || payload.messageId,
    timestamp: undefined,
    createdAt: payload.created_at || payload.createdAt,
    raw: payload,
    messageType: "text"
  });
}

/** Builds the canonical, validated message object shared by all channels. */
function canonical(channel, fields) {
  const fallbackUser = `unknown_${channel}_user`;
  return {
    channel,
    userId: cleanId(fields.userId, fallbackUser),
    userName: cleanText(fields.userName || ""),
    text: cleanText(fields.text || ""),
    messageId: cleanId(fields.messageId, `${channel}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
    messageType: fields.messageType || "text",
    createdAt: fields.createdAt || timestampToIso(fields.timestamp),
    raw: fields.raw || {}
  };
}

function timestampToIso(ts) {
  if (!ts) return new Date().toISOString();
  const num = Number(ts);
  if (!Number.isFinite(num)) return new Date().toISOString();
  // WhatsApp/Meta use seconds; JS Date expects ms.
  const ms = num < 1e12 ? num * 1000 : num;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

// ---------------------------------------------------------------------------
// Outbound (with timeout + retry)
// ---------------------------------------------------------------------------

async function sendInstagramReply(message, reply) {
  const { replyUrl, token } = config.channels.instagram;
  if (!replyUrl) {
    await saveEvent("reply.instagram.missing_url", { userId: message.userId });
    return { sent: false, reason: "INSTAGRAM_REPLY_URL is empty" };
  }
  return postProviderReply("instagram", replyUrl, token, {
    recipient_id: message.userId,
    text: reply,
    channel: "instagram"
  });
}

async function sendWhatsAppReply(message, reply) {
  const whatsapp = config.channels.whatsapp;

  if (whatsapp.replyUrl) {
    return postProviderReply("whatsapp", whatsapp.replyUrl, whatsapp.token, {
      recipient_id: message.userId,
      phone: message.userId,
      text: reply,
      channel: "whatsapp"
    });
  }

  if (whatsapp.cloudAccessToken && whatsapp.phoneNumberId) {
    const url = `https://graph.facebook.com/${whatsapp.graphApiVersion}/${whatsapp.phoneNumberId}/messages`;
    return postProviderReply("whatsapp_cloud", url, whatsapp.cloudAccessToken, {
      messaging_product: "whatsapp",
      to: message.userId,
      type: "text",
      text: { body: reply }
    });
  }

  await saveEvent("reply.whatsapp.missing_config", { userId: message.userId });
  return { sent: false, reason: "WHATSAPP_REPLY_URL or WhatsApp Cloud API config is empty" };
}

/**
 * Single send attempt. Throws on network/HTTP failure so the queue can retry and
 * dead-letter; retry logic is intentionally NOT duplicated here.
 */
async function postProviderReply(provider, url, token, body) {
  const response = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify(body)
    },
    config.queue.timeoutMs
  );
  const text = await response.text();

  if (!response.ok) {
    await saveEvent("reply.failed", { provider, status: response.status, body: safeText(text) });
    throw Object.assign(new Error(`provider ${provider} responded ${response.status}`), {
      statusCode: response.status
    });
  }

  const result = { sent: true, provider, status: response.status, body: safeText(text) };
  await saveEvent("reply.sent", result);
  return result;
}

function safeText(value) {
  return String(value || "")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9._-]+/g, "sk-[REDACTED]")
    .slice(0, 600);
}

