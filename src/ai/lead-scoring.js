import { extractPhone } from "../utils/validate.js";

/**
 * Deterministic, explainable lead scoring.
 *
 * The AI returns its own `lead_score`, but a model number alone is not auditable and
 * drifts between runs. We combine the model's score with hard signals (contact left,
 * budget stated, engagement depth, buying intent) into a final 0-100 score plus a
 * human-readable breakdown, so sales/ops can trust and tune it.
 */

const INTENT_WEIGHTS = {
  lead_capture: 25,
  demo: 18,
  consultation: 18,
  price: 12,
  objection: 6,
  website_or_presentation: 8,
  instagram: 6,
  whatsapp: 6,
  general: 2,
  other: 0
};

const SEGMENT_WEIGHTS = { hot: 25, warm: 12, cold: 0 };

export function computeLeadScore({ aiResult = {}, message = {}, conversation = {} }) {
  const signals = [];
  let score = 0;

  const leadData = aiResult.lead_data || {};
  const phone = leadData.phone || extractPhone(message.text);
  const userMessages = (conversation.messages || []).filter((m) => m.role === "user").length;

  const add = (label, points) => {
    if (points > 0) {
      score += points;
      signals.push({ signal: label, points });
    }
  };

  if (phone) add("contact_provided", 30);
  if ((leadData.budget || "").trim()) add("budget_stated", 12);
  if ((leadData.business_niche || "").trim()) add("niche_identified", 6);
  add(`intent:${aiResult.intent || "other"}`, INTENT_WEIGHTS[aiResult.intent] ?? 0);
  add(`segment:${aiResult.segment || "cold"}`, SEGMENT_WEIGHTS[aiResult.segment] ?? 0);
  if (aiResult.handoff_required) add("handoff_requested", 15);
  if (userMessages >= 3) add("engaged_3plus_messages", 10);

  // Blend with the model's own score (weighted average) so neither side dominates.
  const aiScore = clamp(Number(aiResult.lead_score) || 0, 0, 100);
  const ruleScore = clamp(score, 0, 100);
  const blended = Math.round(ruleScore * 0.6 + aiScore * 0.4);
  const finalScore = clamp(blended, 0, 100);

  return {
    score: finalScore,
    grade: gradeFor(finalScore),
    ruleScore,
    aiScore,
    hasContact: Boolean(phone),
    signals
  };
}

export function gradeFor(score) {
  if (score >= 70) return "hot";
  if (score >= 40) return "warm";
  return "cold";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
