/**
 * The AI response contract. The model is asked to return a strict JSON object;
 * this module is the single source of truth that validates and normalizes that
 * object so the rest of the system always receives well-typed, bounded fields -
 * even if the model hallucinates, omits fields, or returns junk.
 */

export const INTENTS = [
  "general",
  "price",
  "demo",
  "consultation",
  "objection",
  "lead_capture",
  "website_or_presentation",
  "instagram",
  "whatsapp",
  "other"
];

export const SEGMENTS = ["cold", "warm", "hot"];

export const STAGES = [
  "first_contact",
  "qualification",
  "value_explanation",
  "objection_handling",
  "lead_capture",
  "handoff"
];

const DEFAULT_REPLY = "Понял вас. Подскажите, какая у вас ниша бизнеса и через какой канал приходят заявки?";

/**
 * Parses + normalizes raw model content into the canonical contract shape.
 * Returns a fully-populated object; `meta.parseError` flags malformed output.
 */
export function parseAiContract(content, fallbackText = "") {
  let parsed;
  try {
    parsed = JSON.parse(stripCodeFences(content));
  } catch {
    return {
      ...emptyContract(),
      reply: DEFAULT_REPLY,
      intent: "other",
      tags: ["ai_parse_error"],
      lead_data: { ...emptyContract().lead_data, comment: String(fallbackText || "").slice(0, 2000) },
      meta: { parseError: true }
    };
  }

  return normalizeContract(parsed, fallbackText);
}

export function normalizeContract(parsed, fallbackText = "") {
  const leadData = parsed?.lead_data && typeof parsed.lead_data === "object" ? parsed.lead_data : {};

  return {
    reply: nonEmptyString(parsed?.reply, DEFAULT_REPLY).slice(0, 4000),
    intent: oneOf(parsed?.intent, INTENTS, "other"),
    segment: oneOf(parsed?.segment, SEGMENTS, "warm"),
    stage: oneOf(parsed?.stage, STAGES, "qualification"),
    lead_score: clampInt(parsed?.lead_score, 0, 100, 0),
    lead_ready: Boolean(parsed?.lead_ready),
    handoff_required: Boolean(parsed?.handoff_required),
    follow_up_needed: Boolean(parsed?.follow_up_needed),
    follow_up_delay_hours: clampInt(parsed?.follow_up_delay_hours, 1, 168, 24),
    tags: toStringArray(parsed?.tags, 10),
    lead_data: {
      name: cleanField(leadData.name),
      phone: cleanField(leadData.phone),
      business_niche: cleanField(leadData.business_niche),
      interest: cleanField(leadData.interest),
      budget: cleanField(leadData.budget),
      comment: cleanField(leadData.comment) || String(fallbackText || "").slice(0, 2000)
    },
    manager_summary: cleanField(parsed?.manager_summary).slice(0, 1000),
    next_best_action: nonEmptyString(parsed?.next_best_action, "continue_dialog").slice(0, 200),
    meta: { parseError: false }
  };
}

export function emptyContract() {
  return {
    reply: "",
    intent: "other",
    segment: "warm",
    stage: "qualification",
    lead_score: 0,
    lead_ready: false,
    handoff_required: false,
    follow_up_needed: false,
    follow_up_delay_hours: 24,
    tags: [],
    lead_data: { name: "", phone: "", business_niche: "", interest: "", budget: "", comment: "" },
    manager_summary: "",
    next_best_action: "continue_dialog",
    meta: { parseError: false }
  };
}

function stripCodeFences(content) {
  return String(content || "")
    .replace(/^\s*```(?:json)?/i, "")
    .replace(/```\s*$/i, "")
    .trim();
}

function nonEmptyString(value, fallback) {
  const str = String(value ?? "").trim();
  return str || fallback;
}

function cleanField(value) {
  return String(value ?? "").trim();
}

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function toStringArray(value, max) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v) => typeof v === "string" && v.trim())
    .map((v) => v.trim().slice(0, 40))
    .slice(0, max);
}

