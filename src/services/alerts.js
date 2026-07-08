/**
 * Minimal alert engine (Phase 5). No external services: an alert is
 *  1) a per-company (or platform) event `alert.<rule>` in the event log, and
 *  2) an entry in a bounded in-memory ring served by /api/admin/metrics.
 *
 * Cooldown: the same rule+company pair fires at most once per ALERT_COOLDOWN_MS,
 * so a stuck integration cannot spam thousands of identical alerts.
 *
 * Trigger-based rules fire from the code path that observed the condition
 * (cheap, precise): ai_usage_high, openai_unavailable, crm_failures,
 * channel_failures, rate_limited_often, inactive_webhook.
 * Snapshot rules are evaluated on demand by the health/metrics endpoints:
 * dead_letter, queue_backlog, queue_stale.
 */
import { getRepo } from "../repositories/index.js";
import { logger } from "../utils/logger.js";

export const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_RECENT_ALERTS = 100;

const lastFired = new Map(); // `${rule}:${companyId||"platform"}` -> ts
const recent = []; // bounded ring for the metrics endpoint

export const ALERT_RULES = {
  dead_letter: { severity: "critical", label: "Есть dead-letter задачи" },
  queue_backlog: { severity: "warning", label: "Очередь копится (waiting растёт)" },
  queue_stale: { severity: "critical", label: "Очередь стоит: waiting есть, worker не обрабатывает" },
  ai_usage_high: { severity: "warning", label: "AI-бюджет компании использован > 80%" },
  ai_limit_exceeded: { severity: "warning", label: "AI-бюджет компании исчерпан" },
  rate_limited_often: { severity: "warning", label: "Компанию часто ограничивает rate-limit" },
  crm_failures: { severity: "warning", label: "Ошибки отправки в CRM" },
  channel_failures: { severity: "warning", label: "Ошибки ответа в канал" },
  openai_unavailable: { severity: "warning", label: "OpenAI недоступен (fallback-режим)" },
  inactive_webhook: { severity: "info", label: "Webhook приходит в неактивную компанию" }
};

/**
 * Fire an alert (respecting the cooldown). Never throws — alerting must not
 * break the pipeline it observes. Returns true if the alert actually fired.
 */
export async function raiseAlert(rule, { companyId = null, meta = {}, repo = null } = {}) {
  try {
    const def = ALERT_RULES[rule];
    if (!def) return false;
    const key = `${rule}:${companyId || "platform"}`;
    const now = Date.now();
    const prev = lastFired.get(key) || 0;
    if (now - prev < ALERT_COOLDOWN_MS) return false;
    lastFired.set(key, now);

    const entry = { at: new Date().toISOString(), rule, severity: def.severity, label: def.label, companyId, meta };
    recent.push(entry);
    if (recent.length > MAX_RECENT_ALERTS) recent.shift();

    await (repo || getRepo()).saveEvent(companyId, `alert.${rule}`, def.severity === "critical" ? "critical" : "warning", { label: def.label, ...meta });
    logger.warn("alert.fired", { rule, companyId, ...meta });
    return true;
  } catch (e) {
    logger.warn("alert.failed", { rule, error: String(e?.message || e) });
    return false;
  }
}

/** Recent alerts for the metrics endpoint (newest first). */
export function recentAlerts() {
  return [...recent].reverse();
}

/**
 * Snapshot rules — called by /api/admin/health and /api/admin/metrics.
 * Cheap: one queueHealth read. Thresholds deliberately conservative.
 */
export async function evaluateQueueAlerts({ repo = getRepo(), backlogThreshold = 50, staleAfterMs = 5 * 60 * 1000 } = {}) {
  const health = await repo.queueHealth();
  const stats = health.stats || {};
  const fired = [];

  if ((stats.dead_letter || 0) > 0) {
    if (await raiseAlert("dead_letter", { meta: { deadLetter: stats.dead_letter }, repo })) fired.push("dead_letter");
  }
  if ((stats.waiting || 0) >= backlogThreshold) {
    if (await raiseAlert("queue_backlog", { meta: { waiting: stats.waiting }, repo })) fired.push("queue_backlog");
  }
  const oldest = health.oldestWaitingAt ? Date.parse(health.oldestWaitingAt) : 0;
  const lastDone = health.lastCompletedAt ? Date.parse(health.lastCompletedAt) : 0;
  const stale = Boolean(oldest && Date.now() - oldest > staleAfterMs && (!lastDone || lastDone < oldest));
  if (stale) {
    if (await raiseAlert("queue_stale", { meta: { oldestWaitingAt: health.oldestWaitingAt }, repo })) fired.push("queue_stale");
  }
  return { stats, oldestWaitingAt: health.oldestWaitingAt, lastCompletedAt: health.lastCompletedAt, stale, fired };
}

/** Test hooks. */
export function _resetAlertsForTest() {
  lastFired.clear();
  recent.length = 0;
}
export function _setCooldownForTest(key, atMs) {
  lastFired.set(key, atMs);
}
