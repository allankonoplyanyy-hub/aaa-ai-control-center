import { config } from "../config.js";
import { logger } from "../utils/logger.js";
import { withRetry } from "../utils/retry.js";
import { saveDeadLetter, saveEvent } from "../storage/json-store.js";

/**
 * Lightweight in-process job queue with bounded concurrency, exponential-backoff
 * retries and a persistent dead-letter log. This is intentionally dependency-free
 * and single-instance. For horizontal scaling, swap this for BullMQ/Redis or SQS
 * behind the same `enqueue` interface.
 */
class JobQueue {
  constructor({ concurrency = 4, maxRetries = 3, baseDelayMs = 500 } = {}) {
    this.concurrency = concurrency;
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.pending = [];
    this.active = 0;
    this.idleResolvers = [];
  }

  /**
   * Enqueue a named job. `handler` is an async function. Returns a promise that
   * resolves with the handler result (or rejects after retries are exhausted).
   * Fire-and-forget callers can ignore the returned promise — failures are
   * captured in the dead-letter log regardless.
   */
  enqueue(name, handler, meta = {}) {
    return new Promise((resolve, reject) => {
      this.pending.push({ name, handler, meta, resolve, reject });
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const job = this.pending.shift();
      this.active += 1;
      this.#run(job).finally(() => {
        this.active -= 1;
        if (this.active === 0 && this.pending.length === 0) {
          this.idleResolvers.splice(0).forEach((fn) => fn());
        }
        this.#drain();
      });
    }
  }

  async #run(job) {
    try {
      const result = await withRetry(() => job.handler(), {
        retries: this.maxRetries,
        baseDelayMs: this.baseDelayMs,
        onRetry: (error, attempt, delay) =>
          logger.warn("queue.job.retry", {
            job: job.name,
            attempt,
            delayMs: delay,
            error: String(error?.message || error)
          })
      });
      job.resolve(result);
    } catch (error) {
      logger.error("queue.job.failed", {
        job: job.name,
        meta: job.meta,
        error: String(error?.message || error)
      });
      await saveDeadLetter({
        job: job.name,
        meta: job.meta,
        error: String(error?.message || error)
      }).catch(() => {});
      await saveEvent("queue.dead_letter", { job: job.name, error: String(error?.message || error) }).catch(
        () => {}
      );
      job.reject(error);
    }
  }

  /** Resolves once all in-flight and pending jobs have finished. Used on shutdown. */
  onIdle() {
    if (this.active === 0 && this.pending.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  stats() {
    return { pending: this.pending.length, active: this.active };
  }
}

export const queue = new JobQueue({
  concurrency: config.queue.concurrency,
  maxRetries: config.queue.maxRetries,
  baseDelayMs: config.queue.baseDelayMs
});
