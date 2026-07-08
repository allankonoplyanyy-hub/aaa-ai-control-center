/**
 * Queue worker runner. Claims jobs from the repo-backed queue (memory or
 * Postgres FOR UPDATE SKIP LOCKED), dispatches to a handler, and
 * completes/retries/dead-letters. `drainQueue` is the deterministic test entry.
 */
import { getRepo } from "../repositories/index.js";
import { processInbound } from "./processInbound.js";
import { processBitrix24, processTelegram, processChannelReply } from "./outbound.js";
import { logger } from "../utils/logger.js";
import { workerHeartbeat, workerProcessed, recordCompany, recordError } from "../services/metrics.js";
import { classifyError } from "../services/errorClassifier.js";

export const HANDLERS = {
  "inbound.process": processInbound,
  "crm.bitrix24": processBitrix24,
  "telegram.notify": processTelegram,
  "channel.reply": processChannelReply
};

export function registerHandler(type, fn) {
  HANDLERS[type] = fn;
}

/** Process at most one job. Returns the job result, or null if the queue is empty. */
export async function processOneJob({ retryBaseMs = 500 } = {}) {
  const repo = getRepo();
  const job = await repo.claimJob();
  if (!job) return null;
  const handler = HANDLERS[job.type];
  try {
    if (!handler) throw new Error(`no_handler:${job.type}`);
    const result = await handler(job);
    await repo.completeJob(job.id);
    workerProcessed(true);
    return { id: job.id, ok: true, result };
  } catch (error) {
    const msg = String(error?.message || error);
    await repo.failJob(job.id, msg, { retryDelayMs: retryBaseMs * job.attempts });
    const dead = job.attempts >= job.maxAttempts;
    const kind = classifyError(error, { scope: job.type });
    workerProcessed(false);
    recordError({ kind, companyId: job.companyId, scope: job.type, message: msg });
    if (job.companyId) {
      recordCompany(job.companyId, { lastError: `${kind}: ${msg}` });
      await repo
        .incrementUsage(job.companyId, { failedJobs: 1, deadLetterJobs: dead ? 1 : 0 })
        .catch(() => {});
    }
    if (dead) {
      await repo.saveEvent(job.companyId, "queue.dead_letter", "critical", { type: job.type, kind, error: msg });
      logger.error("queue.dead_letter", { type: job.type, jobId: job.id, kind, error: msg });
    }
    return { id: job.id, ok: false, error: msg };
  }
}

/** Drain the queue synchronously until empty (or `max` jobs). Used by tests. */
export async function drainQueue({ retryBaseMs = 0, max = 100000 } = {}) {
  let processed = 0;
  for (let i = 0; i < max; i++) {
    const r = await processOneJob({ retryBaseMs });
    if (!r) break;
    processed += 1;
  }
  return processed;
}

/** Long-running poll loop for the standalone worker process / dev convenience. */
export function startWorkerLoop({ pollIntervalMs = 500 } = {}) {
  let stopped = false;
  (async function loop() {
    while (!stopped) {
      workerHeartbeat();
      try {
        const r = await processOneJob();
        if (!r) await new Promise((res) => setTimeout(res, pollIntervalMs));
      } catch (e) {
        logger.error("worker.loop.error", { error: String(e?.message || e) });
        await new Promise((res) => setTimeout(res, pollIntervalMs));
      }
    }
  })();
  return () => {
    stopped = true;
  };
}
