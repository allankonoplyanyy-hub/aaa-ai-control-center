/**
 * Per-company Instagram Native (Meta Graph API) admin helpers.
 *
 * Each call takes the COMPANY'S OWN page access token. The token is never returned
 * to the client and never logged here — only sanitized results leave this module.
 */
import { config } from "../config.js";
import { providerCall } from "./providerHttp.js";

const TIMEOUT = 10_000;
const graphVersion = () => config.channels.whatsapp.graphApiVersion || "v20.0";

/** The public webhook URL Meta should POST Instagram updates to for this company. */
export function instagramWebhookUrl(slug) {
  return `${config.publicBaseUrl.replace(/\/$/, "")}/webhooks/${slug}/instagram`;
}

/**
 * Validate the page access token by reading the page/IG account node (no send).
 * The token travels in the Authorization header — NOT in the URL query — so it
 * can never surface through URL-bearing error messages or access logs.
 */
export async function verifyInstagramToken({ token, pageId }) {
  if (!token || !pageId) return { ok: false, error: "pageAccessToken и pageId обязательны" };
  const url = `https://graph.facebook.com/${graphVersion()}/${encodeURIComponent(pageId)}?fields=id,name`;
  const r = await providerCall({
    provider: "instagram",
    url,
    options: { method: "GET", headers: { authorization: `Bearer ${token}` } },
    timeoutMs: TIMEOUT,
    retries: 1
  });
  if (!r.ok || r.data?.error) return { ok: false, error: r.data?.error?.message || r.reason, errorKind: r.errorKind };
  return { ok: true, id: r.data.id || "", name: r.data.name || "" };
}

/** Send a test Instagram message to a recipient IGSID via the Graph API. */
export async function sendInstagramTest({ token, pageId, recipientId, text }) {
  if (!token || !pageId) return { sent: false, error: "pageAccessToken и pageId обязательны" };
  if (!recipientId) return { sent: false, error: "Нужен recipientId (IGSID пользователя, написавшего в Direct)" };
  const url = `https://graph.facebook.com/${graphVersion()}/${encodeURIComponent(pageId)}/messages`;
  const r = await providerCall({
    provider: "instagram",
    url,
    options: {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ recipient: { id: recipientId }, message: { text: text || "AAA AI: тестовое сообщение Instagram." }, messaging_type: "RESPONSE" })
    },
    timeoutMs: TIMEOUT,
    retries: 1
  });
  if (!r.ok || r.data?.error) return { sent: false, error: r.data?.error?.message || r.reason, errorKind: r.errorKind };
  return { sent: true, messageId: r.data.message_id || "" };
}
