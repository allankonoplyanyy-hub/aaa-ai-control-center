/**
 * Thin HTTP entrypoint (Phase 2 router cleanup).
 *
 * Boot: storage/settings/knowledge -> repo -> seed -> (dev-only in-process worker).
 * Per request: request id -> rate limit -> route through, IN ORDER:
 *   1. GET /health                    (open, cheap)
 *   2. legacy core routes            (global webhooks, demo, control-center, settings writes)
 *   3. v2 multi-tenant API           (auth, companies, admin, per-company webhooks, widget)
 *   4. legacy admin reads            (broad `GET /api/*` platform-admin gate — MUST stay
 *                                     after v2, or it would 401 operator RBAC routes)
 *   5. static control-center panel
 *   6. 404
 * Domain logic lives in src/api/*; this file only wires boot, ordering and errors.
 */
import http from "http";
import crypto from "crypto";
import { config, validateConfig } from "./config.js";
import { logger } from "./utils/logger.js";
import { loadKnowledgeBase } from "./knowledge/knowledge-base.js";
import { queue } from "./queue/queue.js";
import { checkRateLimit, startRateLimitSweeper } from "./utils/rate-limit.js";
import { clientIp } from "./utils/security.js";
import { initStore } from "./storage/json-store.js";
import { methodPath, sendJson } from "./utils/http.js";
import { serveControlCenter } from "./control-center.js";
import { loadSettings } from "./settings-store.js";
import { initRepo } from "./repositories/index.js";
import { seedDefaultCompany } from "./services/seed.js";
import { startWorkerLoop } from "./worker/runner.js";
import { handleV2 } from "./api/v2Routes.js";
import { handleLegacyCore, handleLegacyAdminReads } from "./api/legacyRoutes.js";
import { csrfViolation } from "./auth/csrf.js";
import { recordRequest, recordError } from "./services/metrics.js";
import { classifyError } from "./services/errorClassifier.js";
import { applySecurityHeaders } from "./utils/securityHeaders.js";

await initStore();
await loadSettings();
await loadKnowledgeBase();

// ---- v3 multi-tenant foundation ----
await initRepo();
await seedDefaultCompany();
logger.info("repo.ready", { storageMode: config.storageMode, queueMode: config.queueMode });

// In development, run an in-process worker so the queue is processed without a
// separate process. In production, run `npm run worker` separately. Never in test
// (a perpetual loop would keep the event loop alive and hang the smoke suite).
let stopWorker = null;
if (config.worker.enabled && config.env === "development") {
  stopWorker = startWorkerLoop({ pollIntervalMs: config.worker.pollIntervalMs });
}

for (const warning of validateConfig()) {
  logger.warn("config.warning", { warning });
}

const server = http.createServer(async (req, res) => {
  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const route = methodPath(req);
  res.setHeader("x-request-id", requestId);
  applySecurityHeaders(res); // CSP + security headers on every response (incl. static HTML)
  let reqFlags = { rateLimited: false, csrf: false };

  try {
    // Rate limit everything except the lightweight health check.
    if (route !== "GET /health") {
      const rl = checkRateLimit(clientIp(req));
      if (!rl.allowed) {
        reqFlags.rateLimited = true;
        res.setHeader("retry-after", Math.ceil(rl.resetMs / 1000));
        logger.warn("ratelimit.blocked", { requestId, ip: clientIp(req), route });
        return sendJson(res, 429, { error: "Too Many Requests" });
      }
    }

    // CSRF gate (browser cookie mode only). Applies to /api/* writes that are
    // authenticated by the session cookie; Bearer requests, safe methods,
    // webhooks (/webhooks/*), the widget and cookie-less automation are exempt
    // inside csrfViolation. Login is exempt so a stale cookie can re-login.
    if (route.includes(" /api/") && route !== "POST /api/auth/login" && csrfViolation(req)) {
      reqFlags.csrf = true;
      logger.warn("csrf.blocked", { requestId, route });
      return sendJson(res, 403, { error: "CSRF token missing or invalid" });
    }

    const result = await routeRequest(req, res, route);
    return result;
  } catch (error) {
    const statusCode = error.statusCode || 500;
    const kind = classifyError(error, { status: statusCode });
    recordError({ kind, scope: "http", message: `${route}: ${String(error?.message || error)}` });
    if (statusCode >= 500) {
      logger.error("request.error", { requestId, route, kind, error: String(error?.message || error) });
    } else {
      logger.warn("request.rejected", { requestId, route, statusCode, kind, error: String(error?.message || error) });
    }
    return sendJson(res, statusCode, {
      error: statusCode >= 500 ? "Internal server error" : error.message,
      requestId,
      details: config.env === "production" ? undefined : error.message
    });
  } finally {
    const ms = Date.now() - startedAt;
    recordRequest({ route, status: res.statusCode || 0, ms, ...reqFlags });
    logger.info("request", { requestId, route, ms });
  }
});

async function routeRequest(req, res, route) {
  if (route === "GET /health") {
    return sendJson(res, 200, {
      status: "ok",
      service: "AAA AI Channel Backend",
      version: "2.2.0",
      env: config.env,
      channels: ["instagram", "whatsapp", "telegram", "generic"],
      autoSendReplies: config.channels.autoSendReplies,
      processMode: config.processMode,
      aiMode: config.openai.apiKey ? "openai" : "demo",
      queue: queue.stats()
    });
  }

  // ---- Legacy global webhooks + demo + control-center/settings writes ----
  if (await handleLegacyCore(req, res, route)) return true;

  // ---- v2 multi-tenant API + per-company webhooks ----
  if (await handleV2(req, res)) return true;

  // ---- Legacy admin reads (broad GET /api/* gate; must stay after v2) ----
  if (await handleLegacyAdminReads(req, res, route)) return true;

  if (await serveControlCenter(req, res)) return true;

  return sendJson(res, 404, { error: "Route not found" });
}

export const httpServer = server.listen(config.port, () => {
  logger.info("server.started", {
    url: `http://localhost:${config.port}`,
    env: config.env,
    processMode: config.processMode,
    aiMode: config.openai.apiKey ? "openai" : "demo"
  });
});

startRateLimitSweeper();

// ---- Resilience: never let a stray rejection take the process down silently ----
process.on("unhandledRejection", (reason) => logger.error("unhandledRejection", { reason: String(reason) }));
process.on("uncaughtException", (error) => logger.error("uncaughtException", { error: String(error?.message || error) }));

// ---- Graceful shutdown: stop accepting, drain the queue, then exit ----
let shuttingDown = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("server.shutdown", { signal, queue: queue.stats() });
    if (stopWorker) stopWorker();
    httpServer.close();
    try {
      await Promise.race([queue.onIdle(), new Promise((r) => setTimeout(r, 10_000))]);
    } finally {
      process.exit(0);
    }
  });
}
