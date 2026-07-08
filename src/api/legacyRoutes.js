/**
 * Legacy single-tenant routes (v2.x era), moved verbatim from server.js
 * (Phase 2 router cleanup). Same URLs, same response shapes, same auth:
 *
 *  - Global webhooks:   GET /webhooks/meta, POST /webhooks/{instagram,whatsapp,generic}
 *  - Demo endpoint:     POST /api/demo/message (open; used by the panel demo chat)
 *  - Legacy admin API:  /api/control-center, /api/settings, /api/{conversations,
 *                       leads,events,stats} — platform admin only (emergency
 *                       secret OR global admin/owner Bearer token).
 *
 * Split into two phases because ORDER MATTERS relative to the v2 router:
 *  - handleLegacyCore runs BEFORE handleV2 (webhooks/demo/control-center/settings
 *    writes were always matched first);
 *  - handleLegacyAdminReads runs AFTER handleV2: it contains the broad
 *    `GET /api/*` admin gate, which would otherwise 401 v2 RBAC routes like
 *    GET /api/companies for non-platform-admin operators.
 */
import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { generateAiManagerReply } from "../ai/ai-manager.js";
import { normalizeIncomingMessages, sendChannelReply } from "../adapters/channels.js";
import { createBitrix24LeadIfConfigured } from "../crm/bitrix24.js";
import { notifyManagerIfConfigured } from "../crm/telegram.js";
import { buildLead } from "../leads/lead-builder.js";
import { queue } from "../queue/queue.js";
import {
  verifyMetaSignature,
  verifyProviderSecret
} from "../utils/security.js";
import { assertObjectPayload, validateNormalizedMessage } from "../utils/validate.js";
import {
  claimMessageId,
  listConversations,
  listEvents,
  listLeads,
  saveAssistantReply,
  saveEvent,
  saveInboundMessage,
  saveLead,
  storageStats
} from "../storage/json-store.js";
import { getUrl, parseJson, readRawBody, sendJson, sendText } from "../utils/http.js";
import { readControlCenter, saveControlCenter } from "../control-center.js";
import { readSettings, saveSettings } from "../settings-store.js";
import { getRepo } from "../repositories/index.js";
import { isPlatformAdminRequest } from "../auth/access.js";

// ---------------------------------------------------------------------------
// Phase 1: routes matched BEFORE the v2 router. Returns true if handled.
// ---------------------------------------------------------------------------
export async function handleLegacyCore(req, res, route) {
  if (route === "GET /webhooks/meta") return handleMetaVerification(req, res), true;
  if (route === "POST /webhooks/instagram") return (await handleInbound(req, res, "instagram")), true;
  if (route === "POST /webhooks/whatsapp") return (await handleInbound(req, res, "whatsapp")), true;
  if (route === "POST /webhooks/generic") return (await handleInbound(req, res, "generic")), true;
  if (route === "POST /api/demo/message") return (await handleInbound(req, res, "demo")), true;

  if (route === "GET /api/control-center") {
    if (!(await isPlatformAdminRequest(req, getRepo()))) return sendJson(res, 401, { error: "Unauthorized" }), true;
    return sendJson(res, 200, await readControlCenter()), true;
  }
  if (route === "POST /api/control-center") {
    if (!(await isPlatformAdminRequest(req, getRepo()))) return sendJson(res, 401, { error: "Unauthorized" }), true;
    return sendJson(res, 200, await saveControlCenter(await readRawBody(req))), true;
  }
  if (route === "POST /api/settings") {
    if (!(await isPlatformAdminRequest(req, getRepo()))) return sendJson(res, 401, { error: "Unauthorized" }), true;
    return sendJson(res, 200, await saveSettings(await readRawBody(req))), true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Phase 2: broad legacy admin GET gate, matched AFTER the v2 router.
// Preserves the historical contract: ANY unauthenticated GET /api/* -> 401.
// ---------------------------------------------------------------------------
export async function handleLegacyAdminReads(req, res, route) {
  if (!route.startsWith("GET /api/")) return false;
  if (!(await isPlatformAdminRequest(req, getRepo()))) {
    return sendJson(res, 401, { error: "Unauthorized" }), true;
  }
  if (route === "GET /api/conversations") return sendJson(res, 200, { conversations: await listConversations() }), true;
  if (route === "GET /api/leads") return sendJson(res, 200, { leads: await listLeads() }), true;
  if (route === "GET /api/events") return sendJson(res, 200, { events: await listEvents(200) }), true;
  if (route === "GET /api/stats") return sendJson(res, 200, { stats: await storageStats(), queue: queue.stats() }), true;
  if (route === "GET /api/settings") return sendJson(res, 200, readSettings()), true;
  return false;
}

// ---------------------------------------------------------------------------
// Meta verification + legacy inbound pipeline (moved from server.js, unchanged)
// ---------------------------------------------------------------------------
function handleMetaVerification(req, res) {
  const url = getUrl(req);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === config.webhookVerifyToken && challenge) {
    return sendText(res, 200, challenge);
  }
  logger.warn("meta.verification_failed", { mode });
  return sendJson(res, 403, { error: "Webhook verification failed" });
}

async function handleInbound(req, res, channel) {
  const raw = await readRawBody(req);

  // 1) Authenticity: Meta HMAC for IG/WA, shared secret for generic; demo is open (local only).
  const verification = verifyInbound(req, raw, channel);
  if (!verification.ok) {
    await saveEvent("webhook.rejected", { channel, reason: verification.reason });
    logger.warn("webhook.rejected", { channel, reason: verification.reason });
    return sendJson(res, 401, { error: "Webhook authentication failed" });
  }

  // 2) Structure
  const payload = assertObjectPayload(parseJson(raw));
  const messages = normalizeIncomingMessages(channel, payload);

  // 3) Validate + dedup
  const accepted = [];
  const skipped = [];
  for (const message of messages) {
    const check = validateNormalizedMessage(message);
    if (!check.valid || !message.text) {
      const reason = check.valid ? "empty_or_unsupported_message" : check.reason;
      skipped.push({ messageId: message?.messageId, reason });
      await saveEvent("inbound.skipped", { channel, reason, messageType: message?.messageType });
      continue;
    }
    const fresh = await claimMessageId(message.messageId);
    if (!fresh) {
      skipped.push({ messageId: message.messageId, reason: "duplicate" });
      await saveEvent("inbound.duplicate", { channel, messageId: message.messageId });
      continue;
    }
    accepted.push(message);
  }

  // Preserve the original single-message "skipped" response contract.
  if (messages.length <= 1 && accepted.length === 0) {
    const reason = skipped[0]?.reason || "No text message found";
    return sendJson(res, 200, { ok: true, skipped: true, reason });
  }

  // 4) Async ACK for Meta channels: respond fast, process in the background.
  if (config.processMode === "async" && (channel === "instagram" || channel === "whatsapp")) {
    for (const message of accepted) {
      queue
        .enqueue("inbound.process", () => processMessage(message, { awaitOutbound: false }), {
          messageId: message.messageId
        })
        .catch(() => {});
    }
    return sendJson(res, 200, { ok: true, channel, accepted: accepted.length, skipped, mode: "async" });
  }

  // 5) Inline processing (default): full result in the response (back-compatible).
  const results = [];
  for (const message of accepted) {
    results.push(await processMessage(message, { awaitOutbound: true }));
  }

  const first = results[0] || {};
  return sendJson(res, 200, {
    ok: true,
    channel,
    reply: first.reply,
    ai: first.ai,
    lead: first.lead ?? null,
    crm: first.crm ?? null,
    telegram: first.telegram ?? null,
    channelReply: first.channelReply ?? null,
    results,
    skipped
  });
}

/** Core per-message pipeline: persist -> AI -> lead -> CRM/Telegram/reply. */
async function processMessage(message, { awaitOutbound }) {
  const conversation = await saveInboundMessage(message);
  const aiResult = await generateAiManagerReply(conversation, message);
  await saveAssistantReply(message, aiResult.reply, aiResult);

  const outbound = { crm: null, telegram: null, channelReply: null };
  let lead = null;

  if (aiResult.lead_ready || aiResult.handoff_required) {
    lead = buildLead({ message, aiResult, conversation });
    await saveLead(lead);
    outbound.crm = await dispatch("bitrix24.lead", () => createBitrix24LeadIfConfigured(lead), { leadId: lead.id }, awaitOutbound);
    outbound.telegram = await dispatch("telegram.notify", () => notifyManagerIfConfigured(lead), { leadId: lead.id }, awaitOutbound);
  }

  outbound.channelReply = await dispatch(
    "channel.reply",
    () => sendChannelReply(message, aiResult.reply),
    { userId: message.userId },
    awaitOutbound
  );

  return { messageId: message.messageId, userId: message.userId, reply: aiResult.reply, ai: aiResult, lead, ...outbound };
}

/**
 * Routes an outbound side-effect through the retry/dead-letter queue.
 * In inline mode we await the result (and never throw, so a failed CRM call does
 * not 500 the webhook). In async mode we fire-and-forget; failures are dead-lettered.
 */
async function dispatch(name, fn, meta, awaitResult) {
  if (!awaitResult) {
    queue.enqueue(name, fn, meta).catch(() => {});
    return { queued: true };
  }
  try {
    return await queue.enqueue(name, fn, meta);
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

function verifyInbound(req, raw, channel) {
  if (channel === "demo") return { ok: true, reason: "demo" };
  if (channel === "generic") return verifyProviderSecret(req);
  return verifyMetaSignature(req, raw);
}
