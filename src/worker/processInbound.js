/**
 * Inbound job processor (per-company pipeline). Runs in the worker, not the
 * webhook request.
 *
 * AI: if the company has an OpenAI key, calls OpenAI with THAT company's
 * key/model and a compiled per-company system prompt; otherwise deterministic
 * demo mode. Outbound sends (Bitrix24, Telegram, channel reply) are enqueued as
 * separate jobs so they retry/dead-letter independently. The "demo" channel is a
 * sandbox: AI + lead are stored, but no external sends fire.
 */
import { getRepo } from "../repositories/index.js";
import { getCompanyBundle } from "../services/companyRuntimeCache.js";
import { generateCompanyReply, matchAssistant } from "../services/companyAi.js";
import { callCompanyOpenAi } from "../services/companySenders.js";
import { getCompanyLimits, checkAiBudget } from "../services/companyLimits.js";
import { recordCompany } from "../services/metrics.js";
import { raiseAlert } from "../services/alerts.js";
import { logger } from "../utils/logger.js";

export async function processInbound(job) {
  const repo = getRepo();
  const companyId = job.companyId;
  const p = job.payload || {};

  // Cached per-company bundle (runtime/knowledge/assistants/compiled prompt) вЂ”
  // avoids re-reading config + secrets + knowledge for every message.
  const bundle = await getCompanyBundle(companyId);
  if (!bundle) throw new Error("company_not_found");
  const { company, runtime, knowledge, assistants } = bundle;
  if (company.status !== "active") {
    await repo.saveEvent(companyId, "inbound.skipped_company_inactive", "warning", { externalMessageId: p.externalMessageId, status: company.status });
    return { skipped: "company_inactive" };
  }

  // ---- AI: real OpenAI per company (if key) else demo ----
  let ai;
  let aiMode;
  const apiKey = runtime["openai.apiKey"];
  const normalizedText = String(p.text || "").toLowerCase();
  const deterministicSalesIntent = /(дорого|дороговато|дешевле|скидк|много денег|не по карману|подума|поджума|позже|посоветуюсь|надо подумать|потом напишу)/i.test(normalizedText);

  if (deterministicSalesIntent) {
    ai = buildDeterministicSalesReply(p.text);
    aiMode = "demo_guardrail";
  } else if (apiKey) {
    // Phase 4 AI budget: daily/monthly caps guard the company's OpenAI spend.
    // Checked BEFORE any network call; on exceed we answer deterministically
    // (no OpenAI, no junk lead) and record the event for the operator.
    const limits = getCompanyLimits(company, runtime);
    const budget = await checkAiBudget(companyId, limits, repo);
    if (!budget.ok) {
      ai = generateCompanyReply({ company, knowledge, assistants, text: p.text });
      aiMode = "limit_fallback";
      recordCompany(companyId, { aiLimitExceeded: 1 });
      await repo.saveEvent(companyId, "ai.limit_exceeded", "warning", { scope: budget.scope, used: budget.used, limit: budget.limit });
      await raiseAlert("ai_limit_exceeded", { companyId, meta: { scope: budget.scope, used: budget.used, limit: budget.limit }, repo });
    } else {
      try {
        const assistant = matchAssistant(assistants, p.text);
        const systemPrompt = bundle.compiledPrompt(assistant);
        const history = (await repo.listMessages(companyId, p.conversationId, 10))
          .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.text || "") }))
          .filter((m) => m.content);
        ai = await callCompanyOpenAi({ apiKey, model: runtime["openai.model"], systemPrompt, history, text: p.text });
        aiMode = "openai";
        recordCompany(companyId, { aiSuccess: 1 });
        // Count against the AI budget only when OpenAI actually answered; warn
        // the operator BEFORE the budget runs out (>= 80%).
        await repo.incrementDailyUsage(companyId, { aiMessages: 1 }).catch(() => {});
        const usedToday = (budget.usedToday ?? 0) + 1;
        if (usedToday >= limits.dailyAiMessages * 0.8) {
          await raiseAlert("ai_usage_high", { companyId, meta: { usedToday, limit: limits.dailyAiMessages }, repo });
        }
      } catch (e) {
        const kind = e?.errorKind || "openai_error";
        logger.warn("openai.fallback_demo", { companyId, kind, error: String(e?.message || e) });
        ai = generateCompanyReply({ company, knowledge, assistants, text: p.text });
        aiMode = "demo_fallback";
        recordCompany(companyId, { aiFail: 1, lastError: `${kind}: ${String(e?.message || e)}` });
        await raiseAlert("openai_unavailable", { companyId, meta: { kind, error: String(e?.message || e).slice(0, 120) }, repo });
      }
    }
  } else {
    ai = generateCompanyReply({ company, knowledge, assistants, text: p.text });
    aiMode = "demo";
  }

  // Unify demo + OpenAI contract shapes.
  const c = ai.contract || {};
  const phone = c.lead_data?.phone || c.captured?.phone || "";
  const leadReady = Boolean(c.lead_ready);
  const handoff = Boolean(c.handoff_required);

  await repo.addMessage(companyId, {
    conversationId: p.conversationId,
    channel: p.channel,
    direction: "outbound",
    role: "assistant",
    text: ai.reply,
    raw: { contract: c, aiMode }
  });

  await repo.incrementUsage(companyId, {
    messagesIn: 1,
    messagesOut: 1,
    aiTokensIn: ai.tokensIn || 0,
    aiTokensOut: ai.tokensOut || 0,
    aiCostEstimate: ((ai.tokensIn || 0) + (ai.tokensOut || 0)) * 0.0000005,
    aiMessages: aiMode === "openai" ? 1 : 0
  });
  await repo.incrementDailyUsage(companyId, { messagesIn: 1 }).catch(() => {});

  let lead = null;
  if (leadReady || handoff) {
    lead = await repo.saveLead(companyId, {
      conversationId: p.conversationId,
      channel: p.channel,
      name: p.userName || c.lead_data?.name || "",
      phone,
      businessNiche: c.lead_data?.business_niche || c.assistant_key || "",
      interest: c.lead_data?.interest || (p.text || "").slice(0, 200),
      leadScore: c.lead_score ?? (leadReady ? 80 : 40),
      leadStatus: leadReady ? "hot" : "new",
      managerSummary: c.manager_summary || ai.reply
    });
    await repo.saveEvent(companyId, "lead.created", "info", { leadId: lead.id, score: lead.leadScore, aiMode });
    await repo.incrementUsage(companyId, { leadsCreated: 1 }).catch(() => {});
    recordCompany(companyId, { leadsCreated: 1 });

    // Real outbound sends as independent jobs (skip the demo sandbox channel).
    if (p.channel !== "demo") {
      if (runtime["bitrix24.webhookUrl"]) {
        await repo.enqueueJob({ companyId, type: "crm.bitrix24", payload: { lead } });
      }
      if (runtime["telegram.botToken"] && runtime["telegram.managerChatId"]) {
        await repo.enqueueJob({ companyId, type: "telegram.notify", payload: { lead } });
      }
    }
  }

  // Channel auto-reply (real provider) вЂ” instagram/whatsapp only, non-demo.
  if (p.channel !== "demo" && runtime["channels.autoSendReplies"] && (p.channel === "instagram" || p.channel === "whatsapp" || p.channel === "telegram")) {
    await repo.enqueueJob({ companyId, type: "channel.reply", payload: { channel: p.channel, externalUserId: p.externalUserId, text: ai.reply } });
  }

  await repo.saveEvent(companyId, "inbound.processed", "info", { externalMessageId: p.externalMessageId, intent: c.intent, aiMode });
  recordCompany(companyId, { lastSuccess: true });
  return { reply: ai.reply, contract: c, leadId: lead?.id || null, aiMode };
}



function buildDeterministicSalesReply(text) {
  const t = String(text || "").toLowerCase();
  const isThinking = /(подума|поджума|позже|посоветуюсь|надо подумать|потом напишу|не уверен|сравню)/i.test(t);
  const intent = isThinking ? "thinking" : "price_objection";
  const reply = isThinking
    ? "Конечно, подумайте — это нормальное решение, тут лучше не торопиться. Чтобы вам было проще сравнить, могу показать короткий пример под вашу нишу: как AI-менеджер будет отвечать клиентам, собирать заявку и передавать лид. Хотите, покажу пример именно под ваш бизнес?"
    : "Понимаю, цена может казаться высокой. Здесь важно считать не стоимость бота, а сколько заявок теряется из-за долгих ответов и ручной обработки. Можно начать с пилота на одном канале и проверить пользу без большой системы. Какой канал сейчас важнее протестировать первым — Telegram, Instagram, WhatsApp или сайт?";
  return {
    reply,
    contract: {
      intent,
      lead_ready: false,
      handoff_required: false,
      lead_score: isThinking ? 44 : 50,
      lead_data: { name: "", phone: "", interest: text || "", business_niche: "" },
      manager_summary: isThinking
        ? "Клиент хочет подумать; не давить, предложить пример под нишу."
        : "Клиент считает цену высокой; объяснить ценность и предложить пилот.",
      next_best_action: isThinking ? "предложить пример под нишу" : "предложить пилот на одном канале"
    },
    tokensIn: Math.ceil(String(text || "").length / 4),
    tokensOut: Math.ceil(reply.length / 4)
  };
}
