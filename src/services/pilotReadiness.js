/**
 * Honest readiness model. Two views:
 *  - companyPilotReadiness(id): per-company pilot state + checks + missing items.
 *  - platformReadiness(): 3 tiers (local pilot / 100 companies / million-request
 *    future) with statuses ready | needs_live_test | missing | future_scale.
 * Nothing here fakes scale — statuses reflect the actual runtime mode.
 */
import { config } from "../config.js";
import { getRepo } from "../repositories/index.js";
import { resolveCompanyRuntime, readinessFromSetKeys, setKeysFromRuntime } from "./companyConfig.js";
import { encryptionStatus } from "../security/secrets.js";

/**
 * Pure pilot-state derivation. `r` = readinessFromSetKeys(...). No async, no repo
 * calls — shared by the single-company path and the batched all-company snapshot.
 */
function deriveReadiness({ promptLen, baseLen, assistantCount, r, deadLetter }) {
  const checks = {
    aiContext: { ok: promptLen > 40 && (baseLen > 40 || assistantCount > 0), label: "AI-контекст (промт + база/ниша)" },
    assistant: { ok: assistantCount > 0, label: "Хотя бы один ассистент/ниша" },
    queueHealthy: { ok: (deadLetter || 0) === 0, label: "Очередь без dead-letter" },
    channel: { ok: r.channels, soft: true, label: "Живой канал настроен (или demo webhook)" },
    crm: { ok: r.crm, soft: true, label: "CRM/Telegram настроен или выключен осознанно" },
    openai: { ok: r.openai, soft: true, label: "OpenAI ключ (для живых ответов)" },
    liveSecrets: { ok: r.liveSecretsOk, label: "Секреты заданы для живых каналов" }
  };

  const hasAi = checks.aiContext.ok && checks.assistant.ok;
  // 24h pilot needs working AI + a healthy queue. The built-in demo webhook always
  // exists, and CRM can be intentionally disabled (leads stay in the panel).
  const pilot24 = hasAi && checks.queueHealthy.ok;
  const production = pilot24 && r.channels && r.liveSecretsOk &&
    config.storageMode === "postgres" && config.queueMode !== "memory" && encryptionStatus().enabled;

  let state = "not_ready";
  if (hasAi) state = "internal_test";
  if (pilot24) state = "pilot_24h";
  if (production) state = "production";

  const missing = [];
  if (!checks.aiContext.ok) missing.push("AI-контекст слишком короткий (заполни промт и базу/нишу)");
  if (!checks.assistant.ok) missing.push("Нет ассистента/ниши");
  if (!checks.queueHealthy.ok) missing.push(`Есть dead-letter задачи (${deadLetter})`);
  if (state !== "production") {
    if (!r.channels) missing.push("Живой канал не настроен (для пилота можно начать с demo webhook)");
    if (!r.crm) missing.push("CRM/Telegram не настроен (лиды останутся в панели)");
  }

  return { state, checks, missing, channelConfigured: r.channels, crmConfigured: r.crm };
}

/** Pilot state: not_ready < internal_test < pilot_24h < production. Single company. */
export async function companyPilotReadiness(companyId) {
  const repo = getRepo();
  const company = await repo.getCompanyById(companyId);
  if (!company) return null;

  const runtime = await resolveCompanyRuntime(companyId);
  const knowledge = await repo.listKnowledge(companyId);
  const assistants = await repo.listAssistants(companyId);
  const queue = await repo.queueStats();
  const byKey = Object.fromEntries(knowledge.map((d) => [d.key, d]));

  const d = deriveReadiness({
    promptLen: (byKey.system_prompt?.content || "").trim().length,
    baseLen: (byKey.company_base?.content || "").trim().length,
    assistantCount: assistants.length,
    r: readinessFromSetKeys(setKeysFromRuntime(runtime)),
    deadLetter: queue.dead_letter
  });

  return { companyId, slug: company.slug, status: company.status, plan: company.plan, ...d };
}

let _readinessCache = null;
let _readinessCacheAt = 0;
const READINESS_TTL_MS = 10_000;

/** Invalidate the cached platformReadiness (call after writes that change readiness). */
export function invalidateReadinessCache() {
  _readinessCache = null;
}

/** Platform-wide readiness across the 3 honest scale tiers. Cached (TTL) + batched. */
export async function platformReadiness({ force = false } = {}) {
  if (!force && _readinessCache && Date.now() - _readinessCacheAt < READINESS_TTL_MS) {
    return _readinessCache;
  }
  const repo = getRepo();
  const global = await repo.globalStats();
  const enc = encryptionStatus();
  const connected = await repo.ping();

  // One batched snapshot for ALL companies replaces O(companies) round trips.
  const snap = await repo.readinessSnapshot();
  const queue = snap.queue;

  const missing = { openai: [], channel: [], crm: [] };
  const pilot = { not_ready: 0, internal_test: 0, pilot_24h: 0, production: 0 };
  const list = [];
  for (const row of snap.companies) {
    const r = readinessFromSetKeys(row.setKeys);
    const d = deriveReadiness({ promptLen: row.promptLen, baseLen: row.baseLen, assistantCount: row.assistantCount, r, deadLetter: queue.dead_letter });
    pilot[d.state] = (pilot[d.state] || 0) + 1;
    if (!r.openai) missing.openai.push(row.slug);
    if (!d.channelConfigured) missing.channel.push(row.slug);
    if (!d.crmConfigured) missing.crm.push(row.slug);
    list.push({
      id: row.id,
      slug: row.slug,
      name: row.name,
      status: row.status,
      plan: row.plan,
      state: d.state,
      checks: {
        aiContext: d.checks.aiContext.ok,
        channel: d.checks.channel.ok,
        crm: d.checks.crm.ok,
        queueHealthy: d.checks.queueHealthy.ok
      },
      missing: d.missing
    });
  }

  const localPilot = [
    { key: "app_running", label: "Панель запущена и отвечает", status: connected ? "ready" : "missing" },
    { key: "company_isolation", label: "Изоляция данных по компаниям", status: "ready" },
    { key: "queue_visible", label: "Очередь и worker видны оператору", status: "ready" },
    { key: "ai_lab_dry_run", label: "AI Lab dry-run (не создаёт реальные лиды)", status: "ready" },
    { key: "per_company_config", label: "Настройки/секреты отдельно по компаниям", status: "ready" },
    { key: "secrets_write_only", label: "Секреты write-only (не отдаются клиенту)", status: "ready" },
    { key: "async_outbound", label: "Async outbound (CRM/каналы через очередь)", status: "ready" },
    { key: "dead_letter_clear", label: "Нет зависших dead-letter задач", status: (queue.dead_letter || 0) === 0 ? "ready" : "needs_live_test" }
  ];

  const hundredCompanies = [
    { key: "postgres", label: "PostgreSQL вместо JSON", status: config.storageMode === "postgres" ? (connected ? "ready" : "needs_live_test") : "needs_live_test" },
    { key: "durable_queue", label: "Durable queue (Postgres/Redis)", status: config.queueMode !== "memory" ? "ready" : "needs_live_test" },
    { key: "separate_worker", label: "Отдельный worker-процесс (npm run worker)", status: config.env === "development" ? "needs_live_test" : "ready" },
    { key: "fast_ack", label: "Webhook ACK < 1s, обработка async", status: "ready" },
    { key: "secret_encryption", label: "Шифрование секретов at rest", status: enc.enabled ? "ready" : "needs_live_test" },
    { key: "admin_auth", label: "Admin API защищён секретом", status: config.env === "production" ? (process.env.WEBHOOK_SECRET ? "ready" : "missing") : "needs_live_test" },
    { key: "jwt_auth", label: "JWT/session логин операторов", status: config.sessionSecret || config.jwtSecret || config.webhookSecret ? "ready" : "needs_live_test" },
    { key: "webhook_signatures", label: "Строгая проверка подписи webhook (REQUIRE_WEBHOOK_SIGNATURE)", status: config.requireWebhookSignature ? "ready" : "needs_live_test" },
    { key: "load_test", label: "Нагрузочный тест на 100 компаний", status: "needs_live_test" },
    { key: "backup", label: "Бэкап Postgres + восстановление", status: "needs_live_test" }
  ];

  const millionScale = [
    { key: "load_balancer", label: "Reverse proxy / load balancer", status: "future_scale" },
    { key: "multi_web", label: "Несколько web-инстансов", status: "future_scale" },
    { key: "multi_worker", label: "Несколько worker-нод", status: "future_scale" },
    { key: "redis_bullmq", label: "Redis/BullMQ или managed queue", status: "future_scale" },
    { key: "managed_pg", label: "Managed Postgres + connection pooling", status: "future_scale" },
    { key: "caching", label: "Кэш конфигов и промтов компаний", status: "future_scale" },
    { key: "per_company_rate_limits", label: "Per-company rate limits", status: "future_scale" },
    { key: "observability", label: "Мониторинг, метрики, алерты", status: "future_scale" },
    { key: "provider_limits", label: "Лимиты провайдеров (Meta/OpenAI)", status: "future_scale" }
  ];

  const result = {
    storage: { mode: config.storageMode, connected },
    queue: { mode: config.queueMode, stats: queue, failed: queue.failed || 0, deadLetter: queue.dead_letter || 0 },
    worker: { enabled: config.worker.enabled, concurrency: config.worker.concurrency, inProcess: config.env === "development" },
    secrets: enc,
    companies: { total: global.companies, active: global.activeCompanies, pilot, list },
    messagesToday: global.messagesToday,
    missing,
    cachedTtlMs: READINESS_TTL_MS,
    speed: {
      webhookAck: "< 1s",
      aiResponse: "1-5s (зависит от модели и провайдера)",
      note: "Полный AI-ответ через внешний провайдер не гарантируется < 1s. Гарантируется быстрый webhook ACK; ответ уходит async (можно с typing-индикатором)."
    },
    readyForProduction: {
      databaseBacked: config.storageMode === "postgres",
      durableQueue: config.queueMode !== "memory",
      secretEncryption: enc.enabled
    },
    tiers: { localPilot, hundredCompanies, millionScale }
  };

  _readinessCache = result;
  _readinessCacheAt = Date.now();
  return result;
}
