/**
 * v2 multi-tenant API + per-company webhooks. Mounted from server.js before the
 * legacy 404. Returns true if it handled the request.
 *
 * Webhooks: resolve company -> verify -> normalize -> store idempotently ->
 * enqueue -> 200 OK fast. Processing happens in the worker.
 * Company APIs: guarded by the admin secret (isAdminRequest); secrets never returned.
 */
import crypto from "crypto";
import { config } from "../config.js";
import { encryptionStatus } from "../security/secrets.js";
import { getRepo } from "../repositories/index.js";
import { resolveCompany } from "../tenancy/resolveCompany.js";
import { authContext, roleAtLeast, isPlatformAdmin, isOwner, effectiveCompanyRole, ROLES } from "../auth/access.js";
import { hashPassword } from "../auth/password.js";
import { matchPath, audit } from "./routeHelpers.js";
import { handleAuthRoutes } from "./authRoutes.js";
import {
  readCompanyConfig,
  saveCompanyConfig,
  companyReadiness,
  resolveCompanyRuntime,
  readClientAccessPolicy,
  deniedClientConfigKeys
} from "../services/companyConfig.js";
import { setTelegramWebhook, getTelegramWebhookInfo, sendTelegramTest, telegramWebhookUrl } from "../services/telegramAdmin.js";
import { instagramWebhookUrl, verifyInstagramToken, sendInstagramTest } from "../services/instagramAdmin.js";
import { verifyMetaChallenge } from "../services/metaWebhook.js";
import { verifyCompanyWebhook } from "../services/webhookVerify.js";
import { processInbound } from "../worker/processInbound.js";
import { normalizeIncomingMessages } from "../adapters/channels.js";
import { dryRunInbound } from "../services/aiLab.js";
import { companyPilotReadiness, platformReadiness, invalidateReadinessCache } from "../services/pilotReadiness.js";
import { getCompanyLimits, checkCompanyRate, queuePressure, companyUsageReport } from "../services/companyLimits.js";
import { buildCompanyExport } from "../services/companyExport.js";
import { backupStatus, COMPANY_STATUSES, HIDDEN_STATUSES, READ_ONLY_STATUSES, isLoadTestCompany } from "../services/dataSafety.js";
import { requestMetrics, companyMetrics, recordCompany, recentErrorList, workerStatus } from "../services/metrics.js";
import { recentAlerts, evaluateQueueAlerts, raiseAlert } from "../services/alerts.js";
import { invalidateCompanyCache } from "../services/companyRuntimeCache.js";
import { sendJson, sendText, readRawBody, parseJson, getUrl, parsePagination } from "../utils/http.js";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;

/** Normalize the simple website/generic/demo payload shape. */
function normalizeGeneric(payload) {
  const text = payload.text || payload.message_text || payload.message || "";
  if (!text) return [];
  return [
    {
      externalUserId: String(payload.external_user_id || payload.user_id || "anon"),
      userName: payload.user_name || payload.name || "",
      externalMessageId: payload.external_message_id || payload.message_id || null,
      text: String(text)
    }
  ];
}

function normalizeProvider(channel, payload) {
  return normalizeIncomingMessages(channel, payload)
    .filter((m) => m.text)
    .map((m) => ({
      externalUserId: String(m.userId),
      userName: m.userName || "",
      externalMessageId: m.messageId || null,
      text: m.text
    }));
}

// ---------------------------------------------------------------------------
// Webhook handling
// ---------------------------------------------------------------------------
async function handleCompanyWebhook(req, res, { slug, channel }) {
  const repo = getRepo();
  const company = await resolveCompany({ slug });
  if (!company) return sendJson(res, 404, { error: "Unknown company" });
  if (company.status !== "active") {
    await repo.saveEvent(company.id, "webhook.rejected_inactive", "warning", { channel });
    await raiseAlert("inactive_webhook", { companyId: company.id, meta: { channel }, repo });
    return sendJson(res, 200, { ok: true, skipped: "company_inactive" });
  }

  const raw = await readRawBody(req);
  const runtime = await import("../services/companyConfig.js").then((m) => m.resolveCompanyRuntime(company.id));

  // Verify (shared implementation; constant-time secret comparison). With
  // REQUIRE_WEBHOOK_SIGNATURE=1 an UNCONFIGURED secret also rejects, so an
  // unauthenticated POST can never inject messages in production.
  const verification = verifyCompanyWebhook({
    channel,
    runtime,
    headers: req.headers,
    raw,
    strict: config.requireWebhookSignature
  });
  if (!verification.ok) {
    await repo.saveEvent(company.id, "webhook.rejected_unverified", "warning", { channel, reason: verification.reason });
    return sendJson(res, 401, { error: "Webhook verification failed" });
  }

  // ---- Phase 4 guards. Soft-skip with 200 on purpose: a 4xx/5xx would make
  // Meta/Telegram retry-storm the same messages; the event is the audit trail. ----
  const limits = getCompanyLimits(company, runtime);
  const rate = checkCompanyRate("inbound", company.id, limits.inboundPerMinute);
  if (!rate.allowed) {
    recordCompany(company.id, { inboundSkipped: 1, rateLimited: 1 });
    await repo.saveEvent(company.id, "webhook.rate_limited", "warning", { channel, used: rate.used, limit: rate.limit });
    // Frequent limiting = the plan is too small or someone is spamming this slug.
    if (rate.used >= rate.limit * 2) {
      await raiseAlert("rate_limited_often", { companyId: company.id, meta: { channel, used: rate.used, limit: rate.limit }, repo });
    }
    return sendJson(res, 200, { ok: true, skipped: "rate_limited", retryAfterMs: rate.resetMs });
  }
  const pressure = await queuePressure(company.id, limits, repo);
  if (pressure.over) {
    recordCompany(company.id, { inboundSkipped: 1 });
    await repo.saveEvent(company.id, "queue.company_limit_exceeded", "warning", { channel, queued: pressure.queued, limit: pressure.limit });
    return sendJson(res, 200, { ok: true, skipped: "queue_limit", queued: pressure.queued });
  }

  let payload;
  try {
    payload = parseJson(raw);
  } catch {
    return sendJson(res, 400, { error: "Invalid JSON" });
  }

  const messages = channel === "generic" ? normalizeGeneric(payload) : normalizeProvider(channel, payload);
  let accepted = 0;
  let duplicates = 0;

  for (const m of messages) {
    const conv = await repo.upsertConversation(company.id, {
      channel,
      externalUserId: m.externalUserId,
      userName: m.userName
    });
    const claim = await repo.claimInboundMessage(company.id, {
      conversationId: conv.id,
      channel,
      externalMessageId: m.externalMessageId,
      text: m.text,
      raw: { source: channel }
    });
    if (!claim.fresh) {
      duplicates += 1;
      continue;
    }
    await repo.enqueueJob({
      companyId: company.id,
      type: "inbound.process",
      payload: {
        conversationId: conv.id,
        channel,
        externalUserId: m.externalUserId,
        userName: m.userName,
        externalMessageId: m.externalMessageId,
        text: m.text
      }
    });
    accepted += 1;
  }

  await repo.saveEvent(company.id, "webhook.received", "info", { channel, accepted, duplicates });
  recordCompany(company.id, { inboundAccepted: accepted, inboundSkipped: duplicates });
  // Fast ACK вЂ” processing is async in the worker.
  return sendJson(res, 200, { ok: true, company: slug, channel, accepted, duplicates });
}

/**
 * Meta webhook verification (GET hub.challenge). Per company: uses the company's
 * own instagram.verifyToken, falling back to the global WEBHOOK_VERIFY_TOKEN.
 */
async function handleMetaVerify(req, res, { slug }) {
  const url = getUrl(req);
  const company = await resolveCompany({ slug });
  const runtime = company ? await resolveCompanyRuntime(company.id) : {};
  const expected = runtime["instagram.verifyToken"] || config.webhookVerifyToken;
  const challenge = verifyMetaChallenge(
    {
      mode: url.searchParams.get("hub.mode"),
      verifyToken: url.searchParams.get("hub.verify_token"),
      challenge: url.searchParams.get("hub.challenge")
    },
    expected
  );
  if (challenge) return sendText(res, 200, challenge);
  return sendJson(res, 403, { error: "Webhook verification failed" });
}

// ---------------------------------------------------------------------------
// Website chat widget (public, cross-origin). Synchronous: returns the AI reply
// in the HTTP response so the on-page chat can show it immediately. Scoped to the
// company by slug; never exposes secrets; IP rate-limited by the server.
// ---------------------------------------------------------------------------
const WIDGET_CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400"
};

async function handleWebsiteWidget(req, res, { slug }) {
  const repo = getRepo();
  const company = await resolveCompany({ slug });
  if (!company) return sendJson(res, 404, { error: "Unknown company" }, WIDGET_CORS);
  if (company.status !== "active") return sendJson(res, 200, { ok: true, skipped: "company_inactive" }, WIDGET_CORS);

  // Phase 4: the widget is fully public, so it gets a HARD 429 (browsers handle
  // it; there is no provider retry-storm to worry about).
  const limits = getCompanyLimits(company, await resolveCompanyRuntime(company.id));
  const rate = checkCompanyRate("widget", company.id, limits.widgetPerMinute);
  if (!rate.allowed) {
    await repo.saveEvent(company.id, "widget.rate_limited", "warning", { used: rate.used, limit: rate.limit });
    return sendJson(res, 429, { error: "Too many messages, try again in a minute" }, { ...WIDGET_CORS, "retry-after": String(Math.ceil(rate.resetMs / 1000)) });
  }
  await repo.incrementDailyUsage(company.id, { widgetMessages: 1 }).catch(() => {});

  let payload;
  try {
    payload = parseJson(await readRawBody(req));
  } catch {
    return sendJson(res, 400, { error: "Invalid JSON" }, WIDGET_CORS);
  }
  const text = String(payload.text || payload.message || "").trim();
  if (!text) return sendJson(res, 422, { error: "text required" }, WIDGET_CORS);
  if (text.length > 2000) return sendJson(res, 413, { error: "message too long" }, WIDGET_CORS);

  const externalUserId = String(payload.session_id || payload.external_user_id || "web-anon").slice(0, 120);
  const userName = String(payload.user_name || "").slice(0, 120);
  const conv = await repo.upsertConversation(company.id, { channel: "website", externalUserId, userName });
  const claim = await repo.claimInboundMessage(company.id, {
    conversationId: conv.id,
    channel: "website",
    externalMessageId: payload.message_id ? String(payload.message_id).slice(0, 200) : null,
    text,
    raw: { source: "website-widget" }
  });
  if (!claim.fresh) return sendJson(res, 200, { ok: true, skipped: "duplicate" }, WIDGET_CORS);

  // Inline pipeline: AI reply now, lead + CRM/Telegram notifications as usual.
  const result = await processInbound({
    companyId: company.id,
    payload: { conversationId: conv.id, channel: "website", externalUserId, userName, externalMessageId: claim.message?.externalMessageId || null, text }
  });
  return sendJson(res, 200, { ok: true, reply: result.reply, leadCreated: Boolean(result.leadId) }, WIDGET_CORS);
}

// ---------------------------------------------------------------------------
// Production go-live checklist (aggregated server-side signals).
// ---------------------------------------------------------------------------
async function productionCheck() {
  const repo = getRepo();
  const R = await platformReadiness();
  const total = R.companies.total || 0;
  const list = R.companies.list || [];
  const loadtest = list.filter((c) => /^lt-\d{1,6}$/.test(c.slug)).length;
  const openaiOk = total - (R.missing.openai?.length || 0);
  const channelOk = total - (R.missing.channel?.length || 0);
  const crmOk = total - (R.missing.crm?.length || 0);
  const tgOk = list.filter((c) => c.checks?.channel).length; // channel configured (incl. telegram)
  const backups = await backupStatus();
  const authKey = Boolean(config.sessionSecret || config.jwtSecret || config.webhookSecret);

  const checks = [
    { key: "database_connected", label: "Postgres подключён", ok: Boolean(R.storage.connected), required: true },
    { key: "durable_queue", label: "Durable queue (Postgres)", ok: R.queue.mode !== "memory", required: true },
    { key: "queue_healthy", label: "Очередь без dead-letter", ok: (R.queue.deadLetter || 0) === 0, value: R.queue.deadLetter || 0, required: true },
    { key: "secret_encryption", label: "Шифрование секретов at rest", ok: Boolean(R.secrets.enabled), required: true },
    { key: "public_https", label: "Публичный HTTPS (PUBLIC_BASE_URL)", ok: /^https:/i.test(config.publicBaseUrl), value: config.publicBaseUrl, required: true },
    { key: "auth_login", label: "Логин операторов настроен (ключ подписи)", ok: authKey, required: true },
    { key: "admin_secret", label: "Admin-секрет задан (запасной доступ)", ok: Boolean(config.webhookSecret), required: false },
    { key: "openai_configured", label: "OpenAI настроен хотя бы у одной компании", ok: total > 0 && openaiOk > 0, value: `${openaiOk}/${total}`, required: false },
    { key: "channel_configured", label: "Канал настроен (Telegram/IG/WA/сайт)", ok: total > 0 && channelOk > 0, value: `${channelOk}/${total}`, required: false },
    { key: "telegram_ready", label: "Telegram-канал у компаний", ok: tgOk > 0, value: `${tgOk}/${total}`, required: false },
    { key: "crm_configured", label: "CRM/уведомления настроены", ok: total > 0 && crmOk > 0, value: `${crmOk}/${total}`, required: false },
    { key: "backup_present", label: "Есть backup Postgres (.backups)", ok: backups.count > 0, value: backups.count, required: true },
    { key: "backup_fresh", label: "Свежий backup (< 7 дней)", ok: backups.fresh, value: backups.ageHours === null ? "нет бэкапов" : `${backups.ageHours}h назад`, required: false },
    { key: "no_loadtest_companies", label: "Нет load-test компаний (lt-*)", ok: loadtest === 0, value: loadtest, required: true }
  ];

  const requiredFailed = checks.filter((c) => c.required && !c.ok).length;
  return {
    ready: requiredFailed === 0,
    requiredFailed,
    companies: { total, loadtest },
    checks,
    generatedAt: new Date().toISOString()
  };
}

// ---------------------------------------------------------------------------
// Admin user management (Phase A): list, disable/enable, reset password.
// Owner/admin only. The emergency secret acts as owner. Protects the last owner.
// ---------------------------------------------------------------------------
async function handleAdminUsers(req, res, { pathname, method, auth }) {
  const repo = getRepo();
  if (!roleAtLeast(auth.role, "admin")) return sendJson(res, 403, { error: "Недостаточно прав (нужен admin/owner)" });
  const actorId = auth.user?.id || null;

  if (method === "GET" && pathname === "/api/admin/users") {
    const { limit, offset } = parsePagination(getUrl(req), { def: 100, max: 500 });
    return sendJson(res, 200, { users: await repo.listUsers({ limit, offset }) });
  }

  const disable = matchPath(pathname, "/api/admin/users/:id/disable");
  if (disable && method === "POST") {
    const target = await repo.getUserById(disable.id);
    if (!target) return sendJson(res, 404, { error: "User not found" });
    if (await isLastActiveOwner(repo, target)) return sendJson(res, 409, { error: "Нельзя отключить последнего активного owner" });
    await repo.setUserStatus(target.id, "disabled");
    await repo.bumpTokenVersion(target.id); // kill their sessions now
    await audit(req, { action: "user.disabled", entityType: "user", entityId: target.id, actorUserId: actorId, metadata: { email: target.email } });
    return sendJson(res, 200, { ok: true, id: target.id, status: "disabled" });
  }

  const enable = matchPath(pathname, "/api/admin/users/:id/enable");
  if (enable && method === "POST") {
    const target = await repo.getUserById(enable.id);
    if (!target) return sendJson(res, 404, { error: "User not found" });
    await repo.setUserStatus(target.id, "active");
    await audit(req, { action: "user.enabled", entityType: "user", entityId: target.id, actorUserId: actorId, metadata: { email: target.email } });
    return sendJson(res, 200, { ok: true, id: target.id, status: "active" });
  }

  const reset = matchPath(pathname, "/api/admin/users/:id/password");
  if (reset && method === "POST") {
    const target = await repo.getUserById(reset.id);
    if (!target) return sendJson(res, 404, { error: "User not found" });
    const body = parseJson(await readRawBody(req));
    let pwd = String(body.newPassword || "").trim();
    let temporary = false;
    if (!pwd) { pwd = "AAA-" + crypto.randomBytes(6).toString("base64url"); temporary = true; }
    if (pwd.length < 8) return sendJson(res, 422, { error: "Пароль должен быть не короче 8 символов" });
    await repo.setUserPassword(target.id, hashPassword(pwd)); // token_version++ invalidates target's tokens
    await audit(req, { action: "user.password_reset", entityType: "user", entityId: target.id, actorUserId: actorId, metadata: { email: target.email, temporary } });
    // The generated temp password is returned ONCE so the admin can hand it over.
    return sendJson(res, 200, { ok: true, id: target.id, temporary, password: temporary ? pwd : undefined });
  }

  return sendJson(res, 404, { error: "Not found" });
}

/** True if `target` is an owner and the only remaining ACTIVE owner. */
async function isLastActiveOwner(repo, target) {
  if (target.role !== "owner" || target.status !== "active") return false;
  const owners = (await repo.listUsers({ limit: 5000 })).filter((u) => u.role === "owner" && u.status === "active");
  return owners.length <= 1;
}

// ---------------------------------------------------------------------------
// Owner / CEO panel API (platform OWNER only). The emergency admin secret is
// break-glass = owner. A global `admin` is explicitly rejected (403), so the
// hidden owner panel stays hidden from admin/operator/viewer. Thin wrappers over
// existing repo methods; no secrets/hashes ever leave (listUsers already strips).
// ---------------------------------------------------------------------------
async function handleOwnerRoutes(req, res, { pathname, method }) {
  const repo = getRepo();
  const auth = await authContext(req, repo);
  if (!auth.ok) return sendJson(res, 401, { error: "Unauthorized" });
  if (!isOwner(auth)) return sendJson(res, 403, { error: "Доступно только владельцу платформы (owner)" });
  const actorId = auth.user?.id || null;

  // GET /api/owner/overview — platform-wide operational snapshot.
  if (method === "GET" && pathname === "/api/owner/overview") {
    const companies = await repo.listCompanies();
    const cby = { active: 0, paused: 0, archived: 0, soft_deleted: 0 };
    for (const c of companies) cby[c.status] = (cby[c.status] || 0) + 1;
    const users = await repo.listUsers({ limit: 5000 });
    const gs = await repo.globalStats().catch(() => ({}));
    const queue = await evaluateQueueAlerts({ repo }).catch(() => null);
    const alerts = recentAlerts();
    return sendJson(res, 200, {
      companies: { total: companies.length, active: cby.active, paused: cby.paused, archived: cby.archived, soft_deleted: cby.soft_deleted },
      users: { total: users.length, active: users.filter((u) => u.status === "active").length, owners: users.filter((u) => u.role === "owner" && u.status === "active").length },
      leadsTotal: gs.leads ?? null,
      messagesToday: gs.messagesToday ?? null,
      conversations: gs.conversations ?? null,
      alerts: alerts.length,
      alertsCritical: alerts.filter((a) => a.severity === "critical").length,
      deadLetter: queue?.stats?.dead_letter ?? 0,
      queueWaiting: queue?.stats?.waiting ?? 0,
      generatedAt: new Date().toISOString()
    });
  }

  // GET /api/owner/users — all platform users (no hashes, listUsers strips them).
  if (method === "GET" && pathname === "/api/owner/users") {
    return sendJson(res, 200, { users: await repo.listUsers({ limit: 1000 }) });
  }

  // POST /api/owner/users/:id/role { role } — the escalation-sensitive action.
  const uRole = matchPath(pathname, "/api/owner/users/:id/role");
  if (uRole && method === "POST") {
    const target = await repo.getUserById(uRole.id);
    if (!target) return sendJson(res, 404, { error: "User not found" });
    const body = parseJson(await readRawBody(req));
    const role = String(body.role || "").trim();
    if (!ROLES.includes(role)) return sendJson(res, 422, { error: `role должен быть одним из: ${ROLES.join(", ")}` });
    if (actorId && target.id === actorId) return sendJson(res, 409, { error: "Нельзя менять собственную роль" });
    if (role !== "owner" && await isLastActiveOwner(repo, target)) return sendJson(res, 409, { error: "Нельзя понизить последнего активного owner" });
    await repo.setUserRole(target.id, role);
    await repo.bumpTokenVersion(target.id); // re-auth so the new role applies cleanly everywhere
    await audit(req, { action: "user.role_changed", entityType: "user", entityId: target.id, actorUserId: actorId, metadata: { email: target.email, from: target.role, to: role } });
    return sendJson(res, 200, { ok: true, id: target.id, role });
  }

  // POST /api/owner/users/:id/status { status: active|disabled }
  const uStatus = matchPath(pathname, "/api/owner/users/:id/status");
  if (uStatus && method === "POST") {
    const target = await repo.getUserById(uStatus.id);
    if (!target) return sendJson(res, 404, { error: "User not found" });
    const body = parseJson(await readRawBody(req));
    const status = String(body.status || "").trim();
    if (!["active", "disabled"].includes(status)) return sendJson(res, 422, { error: "status: active|disabled" });
    if (status === "disabled" && actorId && target.id === actorId) return sendJson(res, 409, { error: "Нельзя отключить самого себя" });
    if (status === "disabled" && await isLastActiveOwner(repo, target)) return sendJson(res, 409, { error: "Нельзя отключить последнего активного owner" });
    await repo.setUserStatus(target.id, status);
    if (status === "disabled") await repo.bumpTokenVersion(target.id);
    await audit(req, { action: status === "disabled" ? "user.disabled" : "user.enabled", entityType: "user", entityId: target.id, actorUserId: actorId, metadata: { email: target.email } });
    return sendJson(res, 200, { ok: true, id: target.id, status });
  }

  // GET /api/owner/companies — ALL companies incl. soft-deleted (owner sees all).
  if (method === "GET" && pathname === "/api/owner/companies") {
    return sendJson(res, 200, { companies: await repo.listCompanies() });
  }

  // POST /api/owner/companies/:id/status { status }
  const cStatus = matchPath(pathname, "/api/owner/companies/:id/status");
  if (cStatus && method === "POST") {
    const company = await repo.getCompanyById(cStatus.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" });
    const body = parseJson(await readRawBody(req));
    const next = String(body.status || "").trim();
    if (!COMPANY_STATUSES.includes(next)) return sendJson(res, 422, { error: `status: ${COMPANY_STATUSES.join(", ")}` });
    const updated = await repo.updateCompany(company.id, { status: next });
    await audit(req, { companyId: company.id, actorUserId: actorId, action: "company.status_changed", entityType: "company", entityId: company.id, metadata: { from: company.status, to: next } });
    await repo.saveEvent(company.id, "company.status_changed", "info", { from: company.status, to: next });
    invalidateReadinessCache();
    invalidateCompanyCache(company.id);
    return sendJson(res, 200, { ok: true, company: updated });
  }

  // GET /api/owner/access?companyId=... — who has access to a company.
  if (method === "GET" && pathname === "/api/owner/access") {
    const companyId = getUrl(req).searchParams.get("companyId");
    if (!companyId) return sendJson(res, 422, { error: "companyId required" });
    const access = await repo.listAccessForCompany(companyId);
    const users = [];
    for (const a of access) {
      const u = await repo.getUserById(a.userId);
      if (u) users.push({ id: u.id, email: u.email, globalRole: u.role, status: u.status, accessRole: a.role });
    }
    return sendJson(res, 200, { users });
  }

  // POST /api/owner/access/grant { userId, companyId, role }
  if (method === "POST" && pathname === "/api/owner/access/grant") {
    const body = parseJson(await readRawBody(req));
    const userId = String(body.userId || "").trim();
    const companyId = String(body.companyId || "").trim();
    const role = ["viewer", "operator", "admin"].includes(body.role) ? body.role : "operator";
    if (!userId || !companyId) return sendJson(res, 422, { error: "userId and companyId required" });
    if (!(await repo.getUserById(userId))) return sendJson(res, 404, { error: "User not found" });
    if (!(await repo.getCompanyById(companyId))) return sendJson(res, 404, { error: "Company not found" });
    await repo.grantAccess(userId, companyId, role);
    await audit(req, { companyId, actorUserId: actorId, action: "access.granted", entityType: "user", entityId: userId, metadata: { role } });
    return sendJson(res, 200, { ok: true, userId, companyId, role });
  }

  // POST /api/owner/access/revoke { userId, companyId }
  if (method === "POST" && pathname === "/api/owner/access/revoke") {
    const body = parseJson(await readRawBody(req));
    const userId = String(body.userId || "").trim();
    const companyId = String(body.companyId || "").trim();
    if (!userId || !companyId) return sendJson(res, 422, { error: "userId and companyId required" });
    const removed = await repo.revokeAccess(userId, companyId);
    await audit(req, { companyId, actorUserId: actorId, action: "access.revoked", entityType: "user", entityId: userId });
    return sendJson(res, 200, { ok: removed });
  }

  return sendJson(res, 404, { error: "Not found" });
}

// ---------------------------------------------------------------------------
// Company APIs (admin-guarded)
// ---------------------------------------------------------------------------
async function getControlCenter(companyId) {
  const repo = getRepo();
  const company = await repo.getCompanyById(companyId);
  if (!company) return null;
  const docs = await repo.listKnowledge(companyId);
  const byKey = Object.fromEntries(docs.map((d) => [d.key, d]));
  return {
    company,
    knowledge: {
      companyBase: byKey.company_base?.content || "",
      systemPrompt: byKey.system_prompt?.content || ""
    },
    assistants: await repo.listAssistants(companyId),
    readiness: await companyReadiness(companyId)
  };
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export async function handleV2(req, res) {
  const url = getUrl(req);
  const pathname = url.pathname;
  const method = req.method;
  const repo = getRepo();

  // ---- Website chat widget (public, cross-origin, synchronous reply) ----
  const widgetRoute = matchPath(pathname, "/webhooks/:slug/website");
  if (widgetRoute) {
    if (method === "OPTIONS") return (res.writeHead(204, WIDGET_CORS), res.end()), true; // CORS preflight
    if (method === "POST") return (await handleWebsiteWidget(req, res, { slug: widgetRoute.slug })), true;
  }

  // ---- Meta webhook verification (GET hub.challenge) for IG/WA ----
  for (const channel of ["instagram", "whatsapp"]) {
    const gp = method === "GET" && matchPath(pathname, `/webhooks/:slug/${channel}`);
    if (gp) return (await handleMetaVerify(req, res, { slug: gp.slug })), true;
  }

  // ---- Per-company webhooks (no admin auth; own verification) ----
  for (const channel of ["generic", "instagram", "whatsapp", "telegram"]) {
    const p = method === "POST" && matchPath(pathname, `/webhooks/:slug/${channel}`);
    if (p) return (await handleCompanyWebhook(req, res, { slug: p.slug, channel })), true;
  }

  // ---- Auth (public: login/logout/me) ----
  if (pathname.startsWith("/api/auth/")) return (await handleAuthRoutes(req, res, { pathname, method })), true;

  // ---- Owner / CEO panel (platform OWNER only, hidden from admin/operator) ----
  if (pathname.startsWith("/api/owner/")) return (await handleOwnerRoutes(req, res, { pathname, method })), true;

  // Everything else under /api/companies or /api/admin requires admin.
  const isCompanyApi = pathname.startsWith("/api/companies") || pathname.startsWith("/api/admin/");
  if (!isCompanyApi) return false;
  const auth = await authContext(req, repo);
  if (!auth.ok) return sendJson(res, 401, { error: "Unauthorized" }), true;

  // ---- Admin user management (Phase A) — owner/admin only ----
  if (pathname.startsWith("/api/admin/users")) return (await handleAdminUsers(req, res, { pathname, method, auth })), true;

  // GET /api/companies — owner/admin (and the break-glass secret) see ALL; an
  // operator/viewer sees ONLY companies granted via user_company_access. Bounded.
  if (method === "GET" && pathname === "/api/companies") {
    const { limit, offset } = parsePagination(url, { def: 1000, max: 5000 });
    let all = await repo.listCompanies();
    // Soft-deleted tenants are hidden from the normal list; a platform admin can
    // still see them with ?includeDeleted=1 (restore/inspection path).
    const includeDeleted = url.searchParams.get("includeDeleted") === "1" && isPlatformAdmin(auth);
    if (!includeDeleted) all = all.filter((c) => !HIDDEN_STATUSES.has(c.status));
    if (!isPlatformAdmin(auth)) {
      const ids = new Set((await repo.listAccessForUser(auth.user.id)).map((a) => a.companyId));
      all = all.filter((c) => ids.has(c.id));
    }
    const page = all.slice(offset, offset + limit);
    return sendJson(res, 200, { companies: page, total: all.length, limit, offset }), true;
  }
  // POST /api/companies — creating a tenant is a platform-admin action.
  if (method === "POST" && pathname === "/api/companies") {
    if (!roleAtLeast(auth.role, "admin")) return sendJson(res, 403, { error: "Создание компании доступно роли admin/owner" }), true;
    const body = parseJson(await readRawBody(req));
    const name = String(body.name || "").trim();
    const slug = String(body.slug || "").trim().toLowerCase();
    if (!name || !SLUG_RE.test(slug)) return sendJson(res, 422, { error: "name and valid slug required (a-z, 0-9, -)" }), true;
    try {
      const company = await repo.createCompany({ name, slug, plan: body.plan, defaultLanguage: body.defaultLanguage, timezone: body.timezone, monthlyMessageLimit: body.monthlyMessageLimit });
      await audit(req, { companyId: company.id, action: "company.create", entityType: "company", entityId: company.id, metadata: { slug } });
      invalidateReadinessCache();
      return sendJson(res, 201, { company }), true;
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { error: e.message }), true;
    }
  }

  // /api/admin/readiness вЂ” honest 3-tier platform readiness
  // Platform-wide admin endpoints expose cross-company health/readiness, so keep
  // them to platform admin/owner or the break-glass secret. Company-scoped data
  // remains available through /api/companies/:id/* with per-company RBAC below.
  if (["/api/admin/readiness", "/api/admin/queue", "/api/admin/stats", "/api/admin/production-check", "/api/admin/metrics", "/api/admin/health"].includes(pathname) && !isPlatformAdmin(auth)) {
    return sendJson(res, 403, { error: "Недостаточно прав для platform admin endpoint" }), true;
  }

  // /api/admin/metrics — global observability snapshot (Phase 5): HTTP metrics,
  // latency percentiles, recent classified errors, recent alerts, worker, queue.
  if (method === "GET" && pathname === "/api/admin/metrics") {
    const queueSnapshot = await evaluateQueueAlerts({ repo });
    return sendJson(res, 200, {
      requests: requestMetrics(),
      errors: recentErrorList(),
      alerts: recentAlerts(),
      worker: workerStatus(),
      queue: queueSnapshot,
      generatedAt: new Date().toISOString()
    }), true;
  }

  // /api/admin/health — compact traffic-light health for uptime checks/on-call.
  if (method === "GET" && pathname === "/api/admin/health") {
    const queueSnapshot = await evaluateQueueAlerts({ repo });
    const worker = workerStatus();
    const deadLetter = queueSnapshot.stats.dead_letter || 0;
    const status = deadLetter > 0 || queueSnapshot.stale ? "critical" : (queueSnapshot.stats.waiting || 0) >= 50 ? "degraded" : "ok";
    return sendJson(res, 200, {
      status,
      worker: {
        inProcessActive: worker.inProcessActive,
        lastHeartbeatAt: worker.lastHeartbeatAt,
        lastProcessedAt: worker.lastProcessedAt,
        processed: worker.processed,
        failed: worker.failed,
        // Cross-process signal (repo-backed): valid even when the worker is a
        // separate process and this web instance has no in-process heartbeat.
        lastCompletedJobAt: queueSnapshot.lastCompletedAt
      },
      queue: {
        waiting: queueSnapshot.stats.waiting || 0,
        active: queueSnapshot.stats.active || 0,
        deadLetter,
        oldestWaitingAt: queueSnapshot.oldestWaitingAt,
        stale: queueSnapshot.stale
      },
      alertsFired: queueSnapshot.fired,
      generatedAt: new Date().toISOString()
    }), true;
  }

  if (method === "GET" && pathname === "/api/admin/readiness") {
    return sendJson(res, 200, await platformReadiness()), true;
  }
  // /api/admin/queue вЂ” queue + worker health (stats, last processed, oldest waiting,
  // recent dead-letter) for diagnostics. `?limit=` bounds the recent-jobs list.
  if (method === "GET" && pathname === "/api/admin/queue") {
    const { limit } = parsePagination(url, { def: 30, max: 200 });
    const health = await repo.queueHealth();
    return sendJson(res, 200, {
      mode: config.queueMode,
      stats: health.stats,
      lastProcessedAt: health.lastCompletedAt,
      oldestWaitingAt: health.oldestWaitingAt,
      deadLetterCount: health.deadLetterCount,
      deadLetter: health.deadLetter,
      recent: await repo.listJobs({ limit })
    }), true;
  }
  // /api/admin/stats вЂ” global counts (companies, leads, messages today) + queue.
  // Cheap aggregate used by the load test and operator dashboards.
  if (method === "GET" && pathname === "/api/admin/stats") {
    const global = await repo.globalStats();
    return sendJson(res, 200, { ...global, queue: await repo.queueStats(), storageMode: config.storageMode, queueMode: config.queueMode }), true;
  }
  // /api/admin/production-check вЂ” go-live checklist (server-authoritative signals).
  if (method === "GET" && pathname === "/api/admin/production-check") {
    return sendJson(res, 200, await productionCheck()), true;
  }

  // ---- Per-company RBAC gate (Phase B) ----
  // Any /api/companies/:id/* route is gated by the caller's effective role on THAT
  // company: GET = viewer, writes = operator, access management = admin.
  const segs = pathname.split("/").filter(Boolean); // ["api","companies",":id", sub?...]
  if (segs[0] === "api" && segs[1] === "companies" && segs[2]) {
    const companyId = decodeURIComponent(segs[2]);
    const sub = segs[3] || "";
    const role = await effectiveCompanyRole(auth, repo, companyId);
    if (!role) return sendJson(res, 403, { error: "Нет доступа к этой компании" }), true;
    // Lifecycle (status) and membership changes are admin-level; DELETE is gated
    // separately below (platform admin only).
    const need = sub === "users" || sub === "access" || sub === "status" ? "admin" : (method === "GET" ? "viewer" : "operator");
    if (!roleAtLeast(role, need)) return sendJson(res, 403, { error: "Недостаточно прав для этого действия" }), true;

    // Phase 7: archived / soft-deleted tenants are READ-ONLY. Reads stay allowed;
    // the only permitted writes are the status change itself (un-archive path)
    // and DELETE (handled below with its own confirmation rules).
    if (method !== "GET" && sub !== "status" && method !== "DELETE") {
      const target = await repo.getCompanyById(companyId);
      if (target && READ_ONLY_STATUSES.has(target.status)) {
        return sendJson(res, 409, { error: `Компания в статусе ${target.status} — только чтение. Сначала верните статус active.` }), true;
      }
    }
  }

  // ---- Company access management (Phase B) — admin/owner only (gated above) ----
  const cUsers = matchPath(pathname, "/api/companies/:id/users");
  if (cUsers && method === "GET") {
    const access = await repo.listAccessForCompany(cUsers.id);
    const users = [];
    for (const a of access) {
      const u = await repo.getUserById(a.userId);
      if (u) users.push({ id: u.id, email: u.email, globalRole: u.role, status: u.status, accessRole: a.role });
    }
    return sendJson(res, 200, { users }), true;
  }
  const cAccess = matchPath(pathname, "/api/companies/:id/access");
  if (cAccess && method === "POST") {
    const body = parseJson(await readRawBody(req));
    const userId = String(body.userId || "").trim();
    const grantRole = ["viewer", "operator", "admin", "owner"].includes(body.role) ? body.role : "operator";
    if (!userId) return sendJson(res, 422, { error: "userId required" }), true;
    const target = await repo.getUserById(userId);
    if (!target) return sendJson(res, 404, { error: "User not found" }), true;
    await repo.grantAccess(userId, cAccess.id, grantRole);
    await audit(req, { companyId: cAccess.id, actorUserId: auth.user?.id, action: "access.granted", entityType: "user", entityId: userId, metadata: { role: grantRole } });
    return sendJson(res, 200, { ok: true, userId, role: grantRole }), true;
  }
  const cAccessDel = matchPath(pathname, "/api/companies/:id/access/:userId");
  if (cAccessDel && method === "DELETE") {
    const removed = await repo.revokeAccess(cAccessDel.userId, cAccessDel.id);
    await audit(req, { companyId: cAccessDel.id, actorUserId: auth.user?.id, action: "access.revoked", entityType: "user", entityId: cAccessDel.userId });
    return sendJson(res, 200, { ok: removed }), true;
  }

  // ---- Tenant lifecycle (Phase 7) ----
  // POST /api/companies/:id/status { status } — admin+ on the company (gated above).
  // Restoring FROM soft_deleted (and setting it) is platform-admin territory.
  const stR = matchPath(pathname, "/api/companies/:id/status");
  if (stR && method === "POST") {
    const company = await repo.getCompanyById(stR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const body = parseJson(await readRawBody(req));
    const next = String(body.status || "").trim();
    if (!COMPANY_STATUSES.includes(next)) {
      return sendJson(res, 422, { error: `status должен быть одним из: ${COMPANY_STATUSES.join(", ")}` }), true;
    }
    if ((next === "soft_deleted" || company.status === "soft_deleted") && !isPlatformAdmin(auth)) {
      return sendJson(res, 403, { error: "Управление удалёнными компаниями доступно только platform admin" }), true;
    }
    const updated = await repo.updateCompany(company.id, { status: next });
    await audit(req, { companyId: company.id, actorUserId: auth.user?.id, action: "company.status_changed", entityType: "company", entityId: company.id, metadata: { from: company.status, to: next } });
    await repo.saveEvent(company.id, "company.status_changed", "info", { from: company.status, to: next });
    invalidateReadinessCache();
    invalidateCompanyCache(company.id);
    return sendJson(res, 200, { ok: true, company: updated }), true;
  }

  // DELETE /api/companies/:id?confirm=<slug>[&force=true] — platform admin only.
  //  - default: SOFT delete (status=soft_deleted, data intact, hidden from lists);
  //  - force=true: HARD delete with cascade — ONLY for load-test tenants (lt-*).
  const delR = matchPath(pathname, "/api/companies/:id");
  if (delR && method === "DELETE") {
    if (!isPlatformAdmin(auth)) return sendJson(res, 403, { error: "Удаление компаний доступно только platform admin" }), true;
    const company = await repo.getCompanyById(delR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const confirm = url.searchParams.get("confirm") || "";
    if (confirm !== company.slug) {
      return sendJson(res, 400, { error: `Подтверждение обязательно: передайте ?confirm=${company.slug}` }), true;
    }
    const force = url.searchParams.get("force") === "true";
    if (force) {
      if (!isLoadTestCompany(company.slug)) {
        return sendJson(res, 403, { error: "Hard delete разрешён только для load-test компаний (lt-*). Для клиентов используйте soft delete." }), true;
      }
      await repo.deleteCompany(company.id);
      await audit(req, { companyId: null, actorUserId: auth.user?.id, action: "company.hard_deleted", entityType: "company", entityId: company.id, metadata: { slug: company.slug } });
      invalidateReadinessCache();
      invalidateCompanyCache(company.id);
      return sendJson(res, 200, { ok: true, deleted: "hard", slug: company.slug }), true;
    }
    await repo.updateCompany(company.id, { status: "soft_deleted" });
    await audit(req, { companyId: company.id, actorUserId: auth.user?.id, action: "company.soft_deleted", entityType: "company", entityId: company.id, metadata: { slug: company.slug } });
    await repo.saveEvent(company.id, "company.soft_deleted", "warning", { slug: company.slug });
    invalidateReadinessCache();
    invalidateCompanyCache(company.id);
    return sendJson(res, 200, { ok: true, deleted: "soft", slug: company.slug, restore: `POST /api/companies/${company.id}/status {"status":"active"}` }), true;
  }

  // GET /api/companies/:id/export — full client-owned data export, NO secrets
  // (see services/companyExport.js). RBAC: viewer+ on the company (gated above).
  const exR = matchPath(pathname, "/api/companies/:id/export");
  if (exR && method === "GET") {
    const data = await buildCompanyExport(exR.id, repo);
    if (!data) return sendJson(res, 404, { error: "Company not found" }), true;
    await audit(req, { companyId: exR.id, actorUserId: auth.user?.id, action: "company.exported", entityType: "company", entityId: exR.id, metadata: { counts: data.counts } });
    return sendJson(res, 200, data, {
      "content-disposition": `attachment; filename="aaa-export-${data.company.slug}-${data.generatedAt.slice(0, 10)}.json"`
    }), true;
  }

  // Parameterized company routes
  const cc = matchPath(pathname, "/api/companies/:id/control-center");
  if (cc) {
    if (method === "GET") {
      const data = await getControlCenter(cc.id);
      return data ? (sendJson(res, 200, data), true) : (sendJson(res, 404, { error: "Company not found" }), true);
    }
    if (method === "POST") {
      const body = parseJson(await readRawBody(req));
      if (typeof body.companyBase === "string") await repo.upsertKnowledge(cc.id, { type: "company_base", key: "company_base", title: "Компания", content: body.companyBase });
      if (typeof body.systemPrompt === "string") await repo.upsertKnowledge(cc.id, { type: "system_prompt", key: "system_prompt", title: "System prompt", content: body.systemPrompt });
      if (Array.isArray(body.assistants)) {
        for (const a of body.assistants) {
          if (a && a.key) await repo.upsertAssistant(cc.id, a);
        }
      }
      await audit(req, { companyId: cc.id, action: "company.control_center.update", entityType: "knowledge", entityId: cc.id });
      invalidateReadinessCache();
      invalidateCompanyCache(cc.id);
      return sendJson(res, 200, await getControlCenter(cc.id)), true;
    }
  }

  const st = matchPath(pathname, "/api/companies/:id/settings");
  if (st) {
    if (method === "GET") return sendJson(res, 200, await readCompanyConfig(st.id, { includeClientAccessFields: isPlatformAdmin(auth) })), true;
    if (method === "POST") {
      const body = parseJson(await readRawBody(req));
      if (!isPlatformAdmin(auth)) {
        const policy = await readClientAccessPolicy(st.id);
        const denied = deniedClientConfigKeys(body, policy);
        if (denied.length) {
          return sendJson(res, 403, { error: "Эти настройки доступны только владельцу платформы", deniedKeys: denied }), true;
        }
      }
      const saved = await saveCompanyConfig(st.id, body);
      const result = isPlatformAdmin(auth) ? saved : await readCompanyConfig(st.id, { includeClientAccessFields: false });
      await audit(req, { companyId: st.id, action: "company.settings.update", entityType: "settings", entityId: st.id, metadata: { keys: Object.keys(body) } });
      invalidateReadinessCache();
      invalidateCompanyCache(st.id);
      return sendJson(res, 200, result), true;
    }
  }

  const leadsR = matchPath(pathname, "/api/companies/:id/leads");
  if (leadsR && method === "GET") {
    const { limit, offset } = parsePagination(url, { def: 100, max: 500 });
    return sendJson(res, 200, { leads: await repo.listLeads(leadsR.id, limit, offset), limit, offset }), true;
  }

  const convR = matchPath(pathname, "/api/companies/:id/conversations");
  if (convR && method === "GET") {
    const { limit, offset } = parsePagination(url, { def: 100, max: 500 });
    return sendJson(res, 200, { conversations: await repo.listConversations(convR.id, limit, offset), limit, offset }), true;
  }

  const evR = matchPath(pathname, "/api/companies/:id/events");
  if (evR && method === "GET") {
    const { limit, offset } = parsePagination(url, { def: 200, max: 1000 });
    return sendJson(res, 200, { events: await repo.listEvents(evR.id, limit, offset), limit, offset }), true;
  }

  // GET /api/companies/:id/integrations/health — per-integration status (Phase 6).
  // Config-derived (no live provider calls => deterministic and cheap) enriched
  // with runtime failure counters from metrics. RBAC: per-company gate above.
  const ihR = matchPath(pathname, "/api/companies/:id/integrations/health");
  if (ihR && method === "GET") {
    const company = await repo.getCompanyById(ihR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const rt = await resolveCompanyRuntime(company.id);
    const counters = companyMetrics(company.id) || {};
    const item = (configured, warnings = []) => ({
      configured,
      status: !configured ? "not_configured" : warnings.length ? "warning" : "ok",
      warnings
    });

    const telegram = item(Boolean(rt["telegram.botToken"]), [
      ...(rt["telegram.botToken"] && !rt["telegram.managerChatId"] ? ["managerChatId не задан — уведомления о лидах не уходят"] : []),
      ...(rt["telegram.botToken"] && !rt["telegram.webhookSecret"] ? ["webhookSecret не задан — входящие не подписаны"] : [])
    ]);
    const igMeta = (rt["instagram.mode"] || "provider") === "meta";
    const instagram = item(Boolean(rt["instagram.pageAccessToken"] || rt["instagram.replyUrl"]), [
      ...(igMeta && rt["instagram.pageAccessToken"] && !rt["metaAppSecret"] ? ["metaAppSecret не задан — подпись webhook не проверяется"] : []),
      ...(igMeta && rt["instagram.pageAccessToken"] && !(rt["instagram.pageId"] || rt["instagram.instagramBusinessAccountId"]) ? ["pageId не задан"] : [])
    ]);
    const whatsapp = item(Boolean(rt["whatsapp.cloudAccessToken"] || rt["whatsapp.replyUrl"]), [
      ...(rt["whatsapp.cloudAccessToken"] && !rt["whatsapp.phoneNumberId"] ? ["phoneNumberId не задан — Cloud API не сможет отправлять"] : []),
      ...(rt["whatsapp.cloudAccessToken"] && !rt["metaAppSecret"] ? ["metaAppSecret не задан — подпись webhook не проверяется"] : [])
    ]);
    const bitrix24 = item(Boolean(rt["bitrix24.webhookUrl"]), [
      ...((counters.crmFailed || 0) > 0 ? [`ошибки CRM за сессию: ${counters.crmFailed} (см. events)`] : [])
    ]);
    const openai = item(Boolean(rt["openai.apiKey"]), [
      ...((counters.aiFail || 0) > 0 ? [`ошибки OpenAI за сессию: ${counters.aiFail}`] : []),
      ...((counters.aiLimitExceeded || 0) > 0 ? ["AI-бюджет исчерпывался — проверь лимиты плана"] : [])
    ]);
    const website = {
      configured: true, // the widget endpoint always exists for an active company
      status: rt["providerWebhookSecret"] ? "ok" : "warning",
      warnings: rt["providerWebhookSecret"] ? [] : ["providerWebhookSecret не задан — generic webhook не защищён секретом"]
    };
    if ((counters.channelFailed || 0) > 0) {
      for (const ch of [telegram, instagram, whatsapp]) {
        if (ch.configured) ch.warnings.push(`ошибки отправки в каналы за сессию: ${counters.channelFailed}`);
        if (ch.configured && ch.status === "ok") ch.status = "warning";
      }
    }

    return sendJson(res, 200, {
      companyId: company.id,
      slug: company.slug,
      integrations: { telegram, instagram, whatsapp, bitrix24, openai, website },
      generatedAt: new Date().toISOString()
    }), true;
  }

  // GET /api/companies/:id/metrics — per-company runtime metrics (Phase 5):
  // inbound/AI/lead/CRM/channel counters, last success/error, usage + queue.
  // RBAC: gated by the per-company role check above (viewer and up, own company only).
  const cmR = matchPath(pathname, "/api/companies/:id/metrics");
  if (cmR && method === "GET") {
    const company = await repo.getCompanyById(cmR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const usage = await companyUsageReport(company, await resolveCompanyRuntime(company.id), repo);
    return sendJson(res, 200, {
      companyId: company.id,
      slug: company.slug,
      counters: companyMetrics(company.id) || null,
      usage,
      generatedAt: new Date().toISOString()
    }), true;
  }

  // GET /api/companies/:id/usage — monthly usage + Phase 4 limits/queue pressure.
  // `usage` stays as before (backward compatible); the new keys are additive.
  const usR = matchPath(pathname, "/api/companies/:id/usage");
  if (usR && method === "GET") {
    const company = await repo.getCompanyById(usR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const report = await companyUsageReport(company, await resolveCompanyRuntime(company.id), repo);
    return sendJson(res, 200, { usage: await repo.getUsage(usR.id), ...report }), true;
  }

  // GET /api/companies/:id/readiness вЂ” per-company pilot readiness state
  const readyR = matchPath(pathname, "/api/companies/:id/readiness");
  if (readyR && method === "GET") {
    const pr = await companyPilotReadiness(readyR.id);
    return pr ? (sendJson(res, 200, pr), true) : (sendJson(res, 404, { error: "Company not found" }), true);
  }

  // POST /api/companies/:id/ai-lab вЂ” AI dry run (never persists a lead)
  const labR = matchPath(pathname, "/api/companies/:id/ai-lab");
  if (labR && method === "POST") {
    const body = parseJson(await readRawBody(req));
    if (!body.text || !String(body.text).trim()) return sendJson(res, 422, { error: "text required" }), true;
    try {
      const result = await dryRunInbound({ companyId: labR.id, channel: body.channel || "demo", text: String(body.text), userName: body.userName || "Test user", live: Boolean(body.live) });
      return sendJson(res, 200, result), true;
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { error: e.message }), true;
    }
  }

  // ---- Telegram management (per-company; uses the company's own bot token) ----
  // GET  /api/companies/:id/telegram        -> current webhook URL + bot status
  // POST /api/companies/:id/telegram/set-webhook -> register webhook with Telegram
  // POST /api/companies/:id/telegram/test   -> send a test message to the manager chat
  const tgInfo = matchPath(pathname, "/api/companies/:id/telegram");
  if (tgInfo && method === "GET") {
    const company = await repo.getCompanyById(tgInfo.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const runtime = await resolveCompanyRuntime(company.id);
    const token = runtime["telegram.botToken"];
    const expectedUrl = telegramWebhookUrl(company.slug);
    if (!token) return sendJson(res, 200, { configured: false, expectedUrl, hasSecret: Boolean(runtime["telegram.webhookSecret"]), managerChatSet: Boolean(runtime["telegram.managerChatId"]) }), true;
    try {
      const info = await getTelegramWebhookInfo({ token });
      return sendJson(res, 200, { configured: true, expectedUrl, matches: info.url === expectedUrl, hasSecret: Boolean(runtime["telegram.webhookSecret"]), managerChatSet: Boolean(runtime["telegram.managerChatId"]), ...info }), true;
    } catch (e) {
      return sendJson(res, 502, { error: "Telegram API недоступен", detail: String(e.message).slice(0, 200), expectedUrl }), true;
    }
  }
  const tgSet = matchPath(pathname, "/api/companies/:id/telegram/set-webhook");
  if (tgSet && method === "POST") {
    const company = await repo.getCompanyById(tgSet.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const runtime = await resolveCompanyRuntime(company.id);
    const token = runtime["telegram.botToken"];
    if (!token) return sendJson(res, 400, { error: "telegram.botToken не задан в настройках этой компании" }), true;
    try {
      const result = await setTelegramWebhook({ token, slug: company.slug, secret: runtime["telegram.webhookSecret"] });
      await repo.saveEvent(company.id, result.ok ? "telegram.webhook.set" : "telegram.webhook.failed", result.ok ? "info" : "warning", { url: result.url, description: result.description });
      await audit(req, { companyId: company.id, action: "telegram.set_webhook", entityType: "settings", entityId: company.id, metadata: { ok: result.ok } });
      return sendJson(res, result.ok ? 200 : 502, result), true;
    } catch (e) {
      return sendJson(res, 502, { error: "Не удалось вызвать Telegram API", detail: String(e.message).slice(0, 200) }), true;
    }
  }
  const tgTest = matchPath(pathname, "/api/companies/:id/telegram/test");
  if (tgTest && method === "POST") {
    const company = await repo.getCompanyById(tgTest.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const runtime = await resolveCompanyRuntime(company.id);
    const token = runtime["telegram.botToken"];
    const body = parseJson(await readRawBody(req));
    const chatId = String(body.chatId || runtime["telegram.managerChatId"] || "").trim();
    if (!token) return sendJson(res, 400, { error: "telegram.botToken не задан в настройках этой компании" }), true;
    if (!chatId) return sendJson(res, 400, { error: "Нет chatId: задай telegram.managerChatId или передай chatId" }), true;
    try {
      const result = await sendTelegramTest({ token, chatId, text: body.text });
      await repo.saveEvent(company.id, result.sent ? "telegram.test.sent" : "telegram.test.failed", result.sent ? "info" : "warning", { description: result.description });
      return sendJson(res, result.sent ? 200 : 502, result), true;
    } catch (e) {
      return sendJson(res, 502, { error: "Не удалось вызвать Telegram API", detail: String(e.message).slice(0, 200) }), true;
    }
  }

  // ---- Instagram Native management (per-company; Meta Graph API) ----
  // GET  /api/companies/:id/instagram        -> config status + webhook URL (no secrets)
  // POST /api/companies/:id/instagram/check  -> validate page access token via Graph
  // POST /api/companies/:id/instagram/test   -> send a test Instagram message
  const igInfo = matchPath(pathname, "/api/companies/:id/instagram");
  if (igInfo && method === "GET") {
    const company = await repo.getCompanyById(igInfo.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const rt = await resolveCompanyRuntime(company.id);
    return sendJson(res, 200, {
      mode: rt["instagram.mode"] || "provider",
      webhookUrl: instagramWebhookUrl(company.slug),
      pageId: rt["instagram.pageId"] || "",
      igBusinessId: rt["instagram.instagramBusinessAccountId"] || "",
      pageAccessTokenSet: Boolean(rt["instagram.pageAccessToken"]),
      verifyTokenSet: Boolean(rt["instagram.verifyToken"]),
      metaAppSecretSet: Boolean(rt["metaAppSecret"]),
      autoSend: Boolean(rt["channels.autoSendReplies"]),
      providerReplyUrlSet: Boolean(rt["instagram.replyUrl"])
    }), true;
  }
  const igCheck = matchPath(pathname, "/api/companies/:id/instagram/check");
  if (igCheck && method === "POST") {
    const company = await repo.getCompanyById(igCheck.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const rt = await resolveCompanyRuntime(company.id);
    const token = rt["instagram.pageAccessToken"];
    const pageId = rt["instagram.pageId"] || rt["instagram.instagramBusinessAccountId"];
    if (!token || !pageId) return sendJson(res, 400, { error: "Задай Page Access Token и Page ID в настройках Instagram" }), true;
    try {
      const result = await verifyInstagramToken({ token, pageId });
      return sendJson(res, result.ok ? 200 : 502, result), true;
    } catch (e) {
      return sendJson(res, 502, { error: "Не удалось вызвать Graph API", detail: String(e.message).slice(0, 200) }), true;
    }
  }
  const igTest = matchPath(pathname, "/api/companies/:id/instagram/test");
  if (igTest && method === "POST") {
    const company = await repo.getCompanyById(igTest.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const rt = await resolveCompanyRuntime(company.id);
    const token = rt["instagram.pageAccessToken"];
    const pageId = rt["instagram.pageId"] || rt["instagram.instagramBusinessAccountId"];
    const body = parseJson(await readRawBody(req));
    const recipientId = String(body.recipientId || "").trim();
    if (!token || !pageId) return sendJson(res, 400, { error: "Задай Page Access Token и Page ID в настройках Instagram" }), true;
    try {
      const result = await sendInstagramTest({ token, pageId, recipientId, text: body.text });
      await repo.saveEvent(company.id, result.sent ? "instagram.test.sent" : "instagram.test.failed", result.sent ? "info" : "warning", { error: result.error });
      return sendJson(res, result.sent ? 200 : 502, result), true;
    } catch (e) {
      return sendJson(res, 502, { error: "Не удалось вызвать Graph API", detail: String(e.message).slice(0, 200) }), true;
    }
  }

  // POST /api/companies/:id/demo/message вЂ” synchronous test (runs the pipeline inline)
  const demoR = matchPath(pathname, "/api/companies/:id/demo/message");
  if (demoR && method === "POST") {
    const company = await repo.getCompanyById(demoR.id);
    if (!company) return sendJson(res, 404, { error: "Company not found" }), true;
    const body = parseJson(await readRawBody(req));
    const [m] = normalizeGeneric(body);
    if (!m) return sendJson(res, 422, { error: "message text required" }), true;
    const conv = await repo.upsertConversation(company.id, { channel: "demo", externalUserId: m.externalUserId, userName: m.userName });
    const claim = await repo.claimInboundMessage(company.id, { conversationId: conv.id, channel: "demo", externalMessageId: m.externalMessageId, text: m.text, raw: {} });
    if (!claim.fresh) return sendJson(res, 200, { ok: true, skipped: "duplicate" }), true;
    const result = await processInbound({ companyId: company.id, payload: { conversationId: conv.id, channel: "demo", externalUserId: m.externalUserId, userName: m.userName, externalMessageId: m.externalMessageId, text: m.text } });
    return sendJson(res, 200, { ok: true, ...result }), true;
  }

  return false;
}









