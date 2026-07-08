import { config } from "../config.js";

/**
 * Minimal in-memory fixed-window rate limiter keyed by client IP.
 * Suitable for a single-instance deployment. For multi-instance, put a shared
 * store (Redis) behind the same interface, or rate-limit at the reverse proxy.
 */
const buckets = new Map();

export function createFixedWindowRateLimiter({ windowMs, max, prefix = "custom" }) {
  const localBuckets = new Map();
  const limitWindowMs = Number(windowMs) > 0 ? Number(windowMs) : 60_000;
  const limitMax = Number(max) > 0 ? Number(max) : 10;

  function check(key) {
    const now = Date.now();
    const scopedKey = `${prefix}:${key}`;
    let bucket = localBuckets.get(scopedKey);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + limitWindowMs };
      localBuckets.set(scopedKey, bucket);
    }

    bucket.count += 1;
    return {
      allowed: bucket.count <= limitMax,
      remaining: Math.max(0, limitMax - bucket.count),
      resetMs: Math.max(0, bucket.resetAt - now),
      limit: limitMax
    };
  }

  function reset(key) {
    if (key) localBuckets.delete(`${prefix}:${key}`);
    else localBuckets.clear();
  }

  return { check, reset };
}
export function checkRateLimit(key) {
  if (!config.rateLimit.enabled) {
    return { allowed: true, remaining: Infinity, resetMs: 0 };
  }

  const now = Date.now();
  const windowMs = config.rateLimit.windowMs;
  const max = config.rateLimit.max;

  let bucket = buckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs };
    buckets.set(key, bucket);
  }

  bucket.count += 1;
  const allowed = bucket.count <= max;
  return {
    allowed,
    remaining: Math.max(0, max - bucket.count),
    resetMs: Math.max(0, bucket.resetAt - now),
    limit: max
  };
}

/** Periodically drops expired buckets so the map does not grow unbounded. */
export function startRateLimitSweeper() {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (now >= bucket.resetAt) buckets.delete(key);
    }
  }, Math.max(30_000, config.rateLimit.windowMs));
  timer.unref?.();
  return timer;
}


