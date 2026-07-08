/**
 * AI Test Lab — per-company dry run. Runs the AI for a company WITHOUT persisting
 * anything (no message, no lead, no usage, no outbound). Returns the reply, the
 * contract, a lead preview and a "what would be sent to CRM" preview.
 *
 * Safe for sales demos and pilots: never creates real leads. `live:true` uses the
 * company's real OpenAI key (still no persistence); otherwise deterministic demo.
 */
import { getCompanyBundle } from "./companyRuntimeCache.js";
import { generateCompanyReply, matchAssistant } from "./companyAi.js";
import { callCompanyOpenAi } from "./companySenders.js";

export async function dryRunInbound({ companyId, channel = "demo", text, userName = "Test user", live = false }) {
  // Same cached bundle as the worker — dry-run still persists nothing.
  const bundle = await getCompanyBundle(companyId);
  if (!bundle) {
    const e = new Error("company_not_found");
    e.statusCode = 404;
    throw e;
  }
  const { company, runtime, knowledge, assistants } = bundle;
  const apiKey = runtime["openai.apiKey"];

  let ai;
  let mode;
  if (live && apiKey) {
    try {
      const assistant = matchAssistant(assistants, text);
      const systemPrompt = bundle.compiledPrompt(assistant);
      ai = await callCompanyOpenAi({ apiKey, model: runtime["openai.model"], systemPrompt, history: [], text });
      mode = "live";
    } catch (e) {
      ai = generateCompanyReply({ company, knowledge, assistants, text });
      mode = "live_failed_demo_fallback";
    }
  } else {
    ai = generateCompanyReply({ company, knowledge, assistants, text });
    mode = apiKey ? "demo (live available)" : "demo";
  }

  const c = ai.contract || {};
  const phone = c.lead_data?.phone || c.captured?.phone || "";
  const leadReady = Boolean(c.lead_ready);
  const handoff = Boolean(c.handoff_required);
  const leadScore = c.lead_score ?? (leadReady ? 80 : 40);

  const leadPreview = leadReady || handoff
    ? {
        name: userName || c.lead_data?.name || "",
        phone,
        businessNiche: c.lead_data?.business_niche || c.assistant_key || "",
        interest: c.lead_data?.interest || (text || "").slice(0, 200),
        leadScore,
        leadStatus: leadReady ? "hot" : "new",
        managerSummary: c.manager_summary || ai.reply
      }
    : null;

  return {
    mode,
    persisted: false,
    channel,
    reply: ai.reply,
    intent: c.intent || "other",
    leadScore,
    leadReady,
    handoffRequired: handoff,
    assistant: c.assistant_key || matchAssistant(assistants, text)?.key || null,
    leadPreview,
    crmPreview: buildCrmPreview(runtime, leadPreview, channel),
    autoReply: {
      enabled: Boolean(runtime["channels.autoSendReplies"]),
      wouldSend: Boolean(runtime["channels.autoSendReplies"]) && (channel === "instagram" || channel === "whatsapp")
    }
  };
}

/** Describe where the lead WOULD go (no send). */
function buildCrmPreview(runtime, lead, channel) {
  const targets = [];
  if (runtime["bitrix24.webhookUrl"]) {
    const minScore = Number(runtime["bitrix24.minLeadScore"]) || 0;
    targets.push({
      type: "bitrix24",
      configured: true,
      willSend: Boolean(lead) && (lead.leadScore || 0) >= minScore,
      minScore,
      fields: lead ? { NAME: lead.name, PHONE: lead.phone, COMMENTS: `Канал: ${channel}; ниша: ${lead.businessNiche}; интерес: ${lead.interest}; score: ${lead.leadScore}` } : null
    });
  }
  if (runtime["telegram.botToken"] && runtime["telegram.managerChatId"]) {
    targets.push({ type: "telegram", configured: true, willSend: Boolean(lead) });
  }
  if (targets.length === 0) {
    targets.push({ type: "none", configured: false, willSend: false, note: "Лиды остаются в панели — CRM/Telegram не настроены." });
  }
  return targets;
}
