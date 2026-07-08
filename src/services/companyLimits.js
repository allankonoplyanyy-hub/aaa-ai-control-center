/**
 * Per-company quotas, rate limits and AI budget (Phase 4).
 *
 * One company must never be able to: flood the queue, burn the whole OpenAI
 * budget, spam CRM/Telegram, or starve other tenants through the widget.
 *
 * Sources of truth, in priority order:
 *   1. per-company overrides (company_settings keys `limits.*`, 0/empty = unset);
 *   2. company column `monthlyMessageLimit` (existing schema field) for the
 *      monthly AI message cap;
 *   3. the company's plan defaults (PLAN_LIMITS below).
 *
 * Per-minute limiters are in-process fixed windows (same trade-off as the
 * existing per-IP limiter in utils/rate-limit.js: exact for one web/worker
 * instance; move behind Redis for multi-instance). Daily/monthly AI budget is
 * repo-backed (usage_daily + usage_counters), so it survives restarts and is
 * shared across processes.
 */
import { getRepo } from "../repositories/index.js";

/** Plan defaults. Aliases keep the existing plan names working unchanged. */
export const PLAN_LIMITS = {
  starter:    { dailyAiMessages: 300,   monthlyAiMessages: 3000,   maxQueuedJobs: 200,  widgetPerMinute: 20,  inboundPerMinute: 60,  outboundPerMinute: 60 },
  growth:     { dailyAiMessages: 1500,  monthlyAiMessages: 15000,  maxQueuedJobs: 500,  widgetPerMinute: 60,  inboundPerMinute: 180, outboundPerMinute: 180 },
  business:   { dailyAiMessages: 5000,  monthlyAiMessages: 50000,  maxQueuedJobs: 1500, widgetPerMinute: 120, inboundPerMinute: 400, outboundPerMinute: 400 },
  enterprise: { dailyAiMessages: 20000, monthlyAiMessages: 200000, maxQueuedJobs: 5000, widgetPerMinute: 300, inboundPerMinute: 1200, outboundPerMinute: 1200 }
};

/** Existing plan names -> canonical plan keys (do not break current companies). */
const PLAN_ALIASES = { start: "starter", production: "enterprise", default: "starter" };

export function normalizePlan(plan) {
  const p = String(plan || "").toLowerCase();
  if (PLAN_LIMITS[p]) return p;
  return PLAN_ALIASES[p] || "starter";
}

/**
 * Effective limits for a company. `runtime` is the resolved per-company runtime
 * (resolveCompanyRuntime / company bundle); overrides win when > 0.
 */
export function getCompanyLimits(company, runtime = {}) {
  const plan = normalizePlan(company?.plan);
  const base = PLAN_LIMITS[plan];
  const ovr = (key) => {
    const v = Number(runtime[`limits.${key}`]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  };
  const monthlyColumn = Number(company?.monthlyMessageLimit ?? company?.monthly_message_limit);
  return {
    plan,
    dailyAiMessages: ovr("dailyAiMessages") || base.dailyAiMessages,
    monthlyAiMessages:
      ovr("monthlyAiMessages") ||
      (Number.isFinite(monthlyColumn) && monthlyColumn > 0 ? monthlyColumn : base.monthlyAiMessages),
    maxQueuedJobs: ovr("maxQueuedJobs") || base.maxQueuedJobs,
    widgetPerMinute: ovr("widgetPerMinute") || base.widgetPerMinute,
    inboundPerMinute: ovr("inboundPerMinute") || base.inboundPerMinute,
    outboundPerMinute: ovr("outboundPerMinute") || base.outboundPerMinute
  };
}

// ---------------------------------------------------------------------------
// Per-minute fixed windows, keyed by scope + companyId. The max is passed at
// check time (plans differ per company), unlike utils/rate-limit.js factories.
// ---------------------------------------------------------------------------
const WINDOW_MS = 60_000;
const buckets = new Map(); // `${scope}:${companyId}` -> { count, resetAt }
let lastSweep = Date.now();

/** True result = allowed. Scope: "inbound" | "widget" | "outbound". */
export function checkCompanyRate(scope, companyId, maxPerMinute) {
  const now = Date.now();
  // Opportunistic sweep so the map cannot grow unbounded across many tenants.
  if (now - lastSweep > WINDOW_MS * 5) {
    lastSweep = now;
    for (const [k, b] of buckets) if (now >= b.resetAt) buckets.delete(k);
  }
  const key = `${scope}:${companyId}`;
  let bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + WINDOW_MS };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  const max = Number(maxPerMinute) > 0 ? Number(maxPerMinute) : Infinity;
  return {
    allowed: bucket.count <= max,
    used: bucket.count,
    limit: max,
    resetMs: Math.max(0, bucket.resetAt - now)
  };
}

/** Test hook: clear the in-process windows. */
export function _resetCompanyRateForTest() {
  buckets.clear();
}

// ---------------------------------------------------------------------------
// Queue pressure + AI budget (repo-backed, cross-process)
// ---------------------------------------------------------------------------

/** How many waiting/active jobs this company already has vs its cap. */
export async function queuePressure(companyId, limits, repo = getRepo()) {
  const queued = await repo.countActiveJobs(companyId);
  return { queued, limit: limits.maxQueuedJobs, over: queued >= limits.maxQueuedJobs };
}

export function todayKey(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

const num = (row, camel, snake) => Number(row?.[camel] ?? row?.[snake] ?? 0) || 0;

/**
 * Daily + monthly AI budget check. `{ ok:true }` or
 * `{ ok:false, scope:"daily"|"monthly", used, limit }`. Never throws — a broken
 * usage read must not take the message pipeline down (fails open, logged by caller).
 */
export async function checkAiBudget(companyId, limits, repo = getRepo()) {
  try {
    const [daily, monthly] = await Promise.all([
      repo.getDailyUsage(companyId, todayKey()),
      repo.getUsage(companyId)
    ]);
    const usedToday = num(daily, "aiMessages", "ai_messages");
    if (usedToday >= limits.dailyAiMessages) {
      return { ok: false, scope: "daily", used: usedToday, limit: limits.dailyAiMessages };
    }
    const usedMonth = num(monthly, "aiMessages", "ai_messages");
    if (usedMonth >= limits.monthlyAiMessages) {
      return { ok: false, scope: "monthly", used: usedMonth, limit: limits.monthlyAiMessages };
    }
    return { ok: true, usedToday, usedMonth };
  } catch {
    return { ok: true, degraded: true };
  }
}

/** Usage + limits + queue pressure snapshot for the admin API. */
export async function companyUsageReport(company, runtime, repo = getRepo()) {
  const limits = getCompanyLimits(company, runtime);
  const [daily, monthly, queued] = await Promise.all([
    repo.getDailyUsage(company.id, todayKey()),
    repo.getUsage(company.id),
    repo.countActiveJobs(company.id)
  ]);
  const aiToday = num(daily, "aiMessages", "ai_messages");
  const aiMonth = num(monthly, "aiMessages", "ai_messages");
  return {
    plan: limits.plan,
    limits,
    today: { aiMessages: aiToday, messagesIn: num(daily, "messagesIn", "messages_in") },
    month: {
      aiMessages: aiMonth,
      messagesIn: num(monthly, "messagesIn", "messages_in"),
      messagesOut: num(monthly, "messagesOut", "messages_out"),
      leadsCreated: num(monthly, "leadsCreated", "leads_created"),
      failedJobs: num(monthly, "failedJobs", "failed_jobs"),
      deadLetterJobs: num(monthly, "deadLetterJobs", "dead_letter_jobs")
    },
    percentUsed: {
      daily: Math.min(100, Math.round((aiToday / limits.dailyAiMessages) * 100)),
      monthly: Math.min(100, Math.round((aiMonth / limits.monthlyAiMessages) * 100))
    },
    overLimit: aiToday >= limits.dailyAiMessages || aiMonth >= limits.monthlyAiMessages,
    queue: { queued, limit: limits.maxQueuedJobs, over: queued >= limits.maxQueuedJobs }
  };
}
