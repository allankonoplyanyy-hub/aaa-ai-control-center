import { computeLeadScore } from "../ai/lead-scoring.js";
import { extractPhone } from "../utils/validate.js";

/**
 * Builds the canonical lead record persisted in storage and sent to CRM/Telegram.
 * Combines the AI contract output, the inbound message, and deterministic lead
 * scoring into one auditable object.
 */
export function buildLead({ message, aiResult, conversation }) {
  const leadData = aiResult.lead_data || {};
  const scoring = computeLeadScore({ aiResult, message, conversation });
  const phone = leadData.phone || extractPhone(message.text);

  return {
    id: `lead_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    channel: message.channel,
    userId: message.userId,
    userName: message.userName || "",
    name: leadData.name || message.userName || "",
    phone,
    businessNiche: leadData.business_niche || "",
    interest: leadData.interest || aiResult.intent || "",
    budget: leadData.budget || "",
    comment: leadData.comment || message.text,
    leadScore: scoring.score,
    grade: scoring.grade,
    scoreSignals: scoring.signals,
    hasContact: scoring.hasContact,
    managerSummary: aiResult.manager_summary || "",
    nextBestAction: aiResult.next_best_action || "",
    segment: aiResult.segment,
    stage: aiResult.stage,
    intent: aiResult.intent,
    source: `${message.channel}:${message.userId}`,
    messageId: message.messageId,
    createdAt: new Date().toISOString(),
    rawAi: aiResult
  };
}
