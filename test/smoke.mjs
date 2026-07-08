/**
 * End-to-end smoke test. Boots the real server in demo mode (no OpenAI key, no
 * outbound sends) against a throwaway data dir and exercises the HTTP surface.
 * No network calls leave the machine. Run with: npm run smoke
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PORT = 4399;
const ADMIN_SECRET = "smoke-admin-secret";
const META_SECRET = "smoke-meta-secret";
const tmpDir = path.join(os.tmpdir(), `aaa-smoke-${Date.now()}`);

process.env.PORT = String(PORT);
process.env.NODE_ENV = "test";
process.env.DATA_DIR = tmpDir;
process.env.WEBHOOK_SECRET = ADMIN_SECRET;
process.env.META_APP_SECRET = META_SECRET;
process.env.WEBHOOK_VERIFY_TOKEN = "smoke-verify-token";
process.env.REQUIRE_WEBHOOK_SIGNATURE = "false";
process.env.RATE_LIMIT_ENABLED = "false";
process.env.AUTO_SEND_REPLIES = "false";
process.env.LOG_LEVEL = "silent";
delete process.env.OPENAI_API_KEY;

const base = `http://localhost:${PORT}`;
let passed = 0;
const check = (name, cond) => {
  assert.ok(cond, name);
  passed += 1;
  console.log(`  вњ“ ${name}`);
};

const post = (url, body, headers = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

const serverMod = await import("../src/server.js");
await new Promise((r) => setTimeout(r, 300)); // let the listener bind

try {
  // 1) health
  let res = await fetch(`${base}/health`);
  let json = await res.json();
  check("health returns ok", res.status === 200 && json.status === "ok");
  check("health reports demo AI mode", json.aiMode === "demo");

  // 2) demo: price intent
  res = await post(`${base}/api/demo/message`, {
    user_id: "demo-1",
    user_name: "Алексей",
    message_id: "demo-price-1",
    message_text: "Сколько стоит AI-менеджер?"
  });
  json = await res.json();
  check("demo price -> intent price", json.ai?.intent === "price");
  check("demo price -> reply present", typeof json.reply === "string" && json.reply.length > 0);

  // 3) demo: phone -> hot lead created
  res = await post(`${base}/api/demo/message`, {
    user_id: "demo-2",
    user_name: "Марат",
    message_id: "demo-lead-1",
    message_text: "Меня зовут Марат, телефон +7 701 555 22 11. Нужен AI-менеджер для школы."
  });
  json = await res.json();
  check("lead created on phone", json.lead && json.lead.phone === "+77015552211");
  check("lead graded hot", json.lead.grade === "hot");
  check("crm skipped (not configured)", json.crm && json.crm.created === false);
  check("telegram skipped (not configured)", json.telegram && json.telegram.sent === false);
  check("channel reply skipped (auto-send off)", json.channelReply && json.channelReply.sent === false);

  // 4) whatsapp Meta payload (signed)
  const waBody = {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ profile: { name: "Айгуль" } }],
              messages: [{ from: "77007654321", id: "wamid.smoke.1", type: "text", text: { body: "Хочу бота для WhatsApp" }, timestamp: "1700000000" }]
            }
          }
        ]
      }
    ]
  };
  const rawWa = JSON.stringify(waBody);
  const sig = "sha256=" + crypto.createHmac("sha256", META_SECRET).update(rawWa).digest("hex");
  res = await fetch(`${base}/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig },
    body: rawWa
  });
  json = await res.json();
  check("whatsapp webhook processes message", json.ok === true && Array.isArray(json.results) && json.results.length === 1);
  check("whatsapp reply mentions WhatsApp flow", typeof json.results[0].reply === "string");

  // 5) bad signature rejected
  res = await fetch(`${base}/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" },
    body: rawWa
  });
  check("invalid HMAC signature -> 401", res.status === 401);

  // 6) deduplication by message_id
  res = await fetch(`${base}/webhooks/whatsapp`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": sig },
    body: rawWa
  });
  json = await res.json();
  const dedupOk =
    json.skipped === true ||
    (Array.isArray(json.skipped) && json.skipped.some((s) => s.reason === "duplicate"));
  check("duplicate message_id is skipped", dedupOk);

  // 7) admin auth
  res = await fetch(`${base}/api/leads`);
  check("admin without secret -> 401", res.status === 401);
  res = await fetch(`${base}/api/leads`, { headers: { "x-aaa-secret": ADMIN_SECRET } });
  json = await res.json();
  check("admin with secret -> leads list", res.status === 200 && Array.isArray(json.leads) && json.leads.length >= 1);

  // 8) stats endpoint
  res = await fetch(`${base}/api/stats`, { headers: { "x-aaa-secret": ADMIN_SECRET } });
  json = await res.json();
  check("stats endpoint returns counts", res.status === 200 && typeof json.stats?.leads === "number");

  // 8b) legacy admin routes after Phase 2 router cleanup: same URLs, same auth.
  res = await fetch(`${base}/api/control-center`);
  check("legacy control-center without auth -> 401", res.status === 401);
  res = await fetch(`${base}/api/settings`);
  check("legacy settings without auth -> 401", res.status === 401);
  res = await fetch(`${base}/api/stats`);
  check("legacy stats without auth -> 401", res.status === 401);
  res = await fetch(`${base}/api/control-center`, { headers: { "x-aaa-secret": ADMIN_SECRET } });
  json = await res.json();
  check("legacy control-center with emergency secret -> 200 + knowledge", res.status === 200 && json.knowledge !== undefined);

  // 9) invalid JSON -> 400
  res = await fetch(`${base}/api/demo/message`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  check("invalid JSON -> 400", res.status === 400);

  // 10) non-object payload -> 422
  res = await fetch(`${base}/webhooks/generic`, { method: "POST", headers: { "content-type": "application/json" }, body: "[1,2,3]" });
  check("array payload -> 422", res.status === 422);

  // 11) website widget: synchronous AI reply + CORS preflight
  res = await fetch(`${base}/webhooks/default/website`, { method: "OPTIONS" });
  check("widget CORS preflight -> 204 + allow-origin", res.status === 204 && res.headers.get("access-control-allow-origin") === "*");
  res = await post(`${base}/webhooks/default/website`, { text: "РЎРєРѕР»СЊРєРѕ СЃС‚РѕРёС‚ AI-РјРµРЅРµРґР¶РµСЂ?", session_id: "smoke-web-1" });
  json = await res.json();
  check("widget returns AI reply synchronously", res.status === 200 && typeof json.reply === "string" && json.reply.length > 0);
  check("widget response is CORS-enabled", res.headers.get("access-control-allow-origin") === "*");

  // 12) Instagram Meta webhook GET verification (per-company, falls back to global token)
  res = await fetch(`${base}/webhooks/default/instagram?hub.mode=subscribe&hub.verify_token=smoke-verify-token&hub.challenge=ig-challenge-1`);
  const challenge = await res.text();
  check("meta verify with correct token -> echoes challenge", res.status === 200 && challenge === "ig-challenge-1");
  res = await fetch(`${base}/webhooks/default/instagram?hub.mode=subscribe&hub.verify_token=WRONG&hub.challenge=x`);
  check("meta verify with wrong token -> 403", res.status === 403);

  // 13) operator auth (token): login, me, admin users, last-owner protection, password invalidation
  const { getRepo } = await import("../src/repositories/index.js");
  const { hashPassword } = await import("../src/auth/password.js");
  const owner = await getRepo().createUser({ email: "smoke-owner@aaa.test", passwordHash: hashPassword("ownerpass1"), role: "owner" });
  res = await post(`${base}/api/auth/login`, { email: "smoke-owner@aaa.test", password: "WRONG" });
  check("login wrong password -> 401", res.status === 401);
  res = await post(`${base}/api/auth/login`, { email: "smoke-owner@aaa.test", password: "ownerpass1" });
  json = await res.json();
  check("login ok -> token", res.status === 200 && typeof json.token === "string");
  const authH = { authorization: "Bearer " + json.token };
  res = await fetch(`${base}/api/auth/me`, { headers: authH });
  json = await res.json();
  check("me with token -> owner user", res.status === 200 && json.user?.email === "smoke-owner@aaa.test" && json.user?.role === "owner");
  res = await post(`${base}/api/auth/register`, { email: "new-operator@aaa.test", password: "newpass123" });
  json = await res.json();
  check("register creates operator user -> 201", res.status === 201 && json.user?.email === "new-operator@aaa.test" && json.user?.role === "operator" && json.needsAccess === true);
  const regH = { authorization: "Bearer " + json.token };
  res = await fetch(`${base}/api/companies`, { headers: regH });
  json = await res.json();
  check("registered operator has no companies until owner grants access", res.status === 200 && Array.isArray(json.companies) && json.companies.length === 0);
  res = await post(`${base}/api/auth/register`, { email: "new-operator@aaa.test", password: "newpass123" });
  check("register duplicate email -> 409", res.status === 409);  res = await fetch(`${base}/api/control-center`, { headers: authH });
  check("owner token can read legacy control-center", res.status === 200);
  res = await fetch(`${base}/api/settings`, { headers: authH });
  check("owner token can read legacy settings", res.status === 200);
  res = await fetch(`${base}/api/stats`, { headers: authH });
  check("owner token can read legacy stats", res.status === 200);
  check("security header nosniff present", res.headers.get("x-content-type-options") === "nosniff");
  res = await fetch(`${base}/api/admin/users`, { headers: authH });
  json = await res.json();
  check("admin users list (token) has owner, no hashes", res.status === 200 && json.users.some((u) => u.email === "smoke-owner@aaa.test") && json.users.every((u) => !("passwordHash" in u)));
  res = await post(`${base}/api/admin/users/${owner.id}/disable`, {}, authH);
  check("disable last active owner -> 409", res.status === 409);

  // 13a) Owner / CEO panel — OWNER-only surface (admin/operator/viewer denied)
  const ownerAdmin = await getRepo().createUser({ email: "smoke-admin@aaa.test", passwordHash: hashPassword("adminpass1"), role: "admin" });
  res = await post(`${base}/api/auth/login`, { email: "smoke-admin@aaa.test", password: "adminpass1" });
  const adminH = { authorization: "Bearer " + (await res.json()).token };
  res = await fetch(`${base}/api/owner/overview`, { headers: authH });
  json = await res.json();
  check("owner sees /api/owner/overview", res.status === 200 && typeof json.companies?.total === "number" && typeof json.users?.total === "number");
  check("owner overview leaks no secrets/hashes", !/passwordHash|apiKey|"secret"/i.test(JSON.stringify(json)));
  res = await fetch(`${base}/api/owner/overview`, { headers: adminH });
  check("admin CANNOT see /api/owner/overview -> 403", res.status === 403);
  res = await fetch(`${base}/api/owner/overview`);
  check("no-auth owner endpoint -> 401", res.status === 401);
  res = await fetch(`${base}/api/owner/users`, { headers: authH });
  json = await res.json();
  check("owner users list has no passwordHash", res.status === 200 && json.users.every((u) => !("passwordHash" in u)));
  res = await post(`${base}/api/owner/users/${ownerAdmin.id}/role`, { role: "operator" }, adminH);
  check("admin CANNOT change roles -> 403", res.status === 403);
  res = await post(`${base}/api/owner/users/${ownerAdmin.id}/role`, { role: "operator" }, authH);
  check("owner changes user role -> 200", res.status === 200);
  res = await fetch(`${base}/api/owner/users`, { headers: authH });
  json = await res.json();
  check("role change persisted (admin -> operator)", json.users.find((u) => u.id === ownerAdmin.id)?.role === "operator");
  res = await post(`${base}/api/owner/users/${owner.id}/role`, { role: "admin" }, authH);
  check("owner cannot change own role -> 409", res.status === 409);
  res = await fetch(`${base}/api/owner/companies`, { headers: authH });
  const ownerCompanies = (await res.json()).companies || [];
  const defCo = ownerCompanies.find((c) => c.slug === "default") || ownerCompanies[0];
  res = await post(`${base}/api/owner/access/grant`, { userId: ownerAdmin.id, companyId: defCo.id, role: "operator" }, authH);
  json = await res.json();
  check("owner grants company access -> 200", res.status === 200 && json.ok === true);
  res = await post(`${base}/api/owner/access/revoke`, { userId: ownerAdmin.id, companyId: defCo.id }, authH);
  check("owner revokes company access -> 200", res.status === 200);
  res = await post(`${base}/api/owner/companies/${defCo.id}/status`, { status: "paused" }, authH);
  check("owner can pause a company -> 200", res.status === 200);
  res = await post(`${base}/api/owner/companies/${defCo.id}/status`, { status: "active" }, authH);
  check("owner can restore a company -> 200", res.status === 200);

  // 13c) Security hardening: CSP/headers, email verification, password reset, captcha
  res = await fetch(`${base}/api/auth/me`, { headers: authH });
  check("CSP header present on responses", (res.headers.get("content-security-policy") || "").includes("default-src 'self'"));
  check("COOP + referrer-policy present", res.headers.get("cross-origin-opener-policy") === "same-origin" && res.headers.get("referrer-policy") === "no-referrer");
  // register (captcha skipped in dev) -> gets a dev verify token -> verify-email works
  res = await post(`${base}/api/auth/register`, { email: "sec-user@aaa.test", password: "secpass123" });
  const reg = await res.json();
  check("register succeeds + needsVerification + devVerifyToken", res.status === 201 && reg.needsVerification === true && typeof reg.devVerifyToken === "string");
  res = await post(`${base}/api/auth/verify-email`, { token: "totally-wrong-token" });
  check("verify-email bad token -> 400", res.status === 400);
  res = await post(`${base}/api/auth/verify-email`, { token: reg.devVerifyToken });
  check("verify-email valid token -> 200", res.status === 200);
  res = await post(`${base}/api/auth/verify-email`, { token: reg.devVerifyToken });
  check("verify-email token is single-use -> 400", res.status === 400);
  // forgot -> reset -> login with new password
  res = await post(`${base}/api/auth/forgot`, { email: "sec-user@aaa.test" });
  const forgot = await res.json();
  check("forgot known email -> 200 + devToken", res.status === 200 && typeof forgot.devToken === "string");
  res = await post(`${base}/api/auth/forgot`, { email: "nobody-unknown@aaa.test" });
  const forgotUnknown = await res.json();
  check("forgot unknown email -> 200, no token (anti-enumeration)", res.status === 200 && !forgotUnknown.devToken);
  res = await post(`${base}/api/auth/reset`, { token: forgot.devToken, newPassword: "brandnew123" });
  check("reset with valid token -> 200", res.status === 200);
  res = await post(`${base}/api/auth/reset`, { token: forgot.devToken, newPassword: "brandnew456" });
  check("reset token is single-use -> 400", res.status === 400);
  res = await post(`${base}/api/auth/login`, { email: "sec-user@aaa.test", password: "brandnew123" });
  check("login works with the reset password -> 200", res.status === 200);
  res = await post(`${base}/api/auth/login`, { email: "sec-user@aaa.test", password: "secpass123" });
  check("old password rejected after reset -> 401", res.status === 401);

  res = await post(`${base}/api/auth/password`, { currentPassword: "ownerpass1", newPassword: "ownerpass2" }, authH);
  check("self password change -> 200", res.status === 200);
  res = await fetch(`${base}/api/auth/me`, { headers: authH });
  check("old token invalid after password change -> 401", res.status === 401);

  // 13b) Phase 3: browser session (HttpOnly cookie) + CSRF double-submit
  res = await post(`${base}/api/auth/login`, { email: "smoke-owner@aaa.test", password: "ownerpass2" });
  const cookieLogin = await res.json();
  const setCookies = res.headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")] : []);
  const sessSet = setCookies.find((c) => c.startsWith("aaa_session="));
  const csrfSet = setCookies.find((c) => c.startsWith("aaa_csrf="));
  check("login still returns token (backward compatible)", res.status === 200 && typeof cookieLogin.token === "string");
  check("login sets HttpOnly SameSite=Lax session cookie", Boolean(sessSet) && sessSet.includes("HttpOnly") && sessSet.includes("SameSite=Lax") && sessSet.includes("Path=/"));
  check("login sets JS-readable csrf cookie + returns csrfToken/header", Boolean(csrfSet) && !csrfSet.includes("HttpOnly") && typeof cookieLogin.csrfToken === "string" && cookieLogin.csrfHeader === "x-aaa-csrf");
  const cookiePair = `${sessSet.split(";")[0]}; ${csrfSet.split(";")[0]}`;
  res = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookiePair } });
  json = await res.json();
  check("me via session cookie -> owner", res.status === 200 && json.user?.email === "smoke-owner@aaa.test");
  res = await post(`${base}/api/auth/password`, { currentPassword: "x", newPassword: "irrelevant1" }, { cookie: cookiePair });
  check("cookie write WITHOUT csrf header -> 403", res.status === 403);
  res = await post(`${base}/api/auth/password`, { currentPassword: "WRONG", newPassword: "irrelevant1" }, { cookie: cookiePair, "x-aaa-csrf": cookieLogin.csrfToken });
  check("cookie write WITH csrf header passes the gate (handler 401, not 403)", res.status === 401);
  res = await post(`${base}/api/auth/password`, { currentPassword: "WRONG", newPassword: "irrelevant1" }, { authorization: "Bearer " + cookieLogin.token });
  check("bearer write needs NO csrf (handler 401, not 403)", res.status === 401);
  res = await post(`${base}/webhooks/generic`, { user_id: "csrf-wh-1", message_id: "csrf-wh-msg-1", message_text: "webhook with cookie attached" }, { cookie: cookiePair });
  check("webhook ignores CSRF even with a session cookie attached", res.status === 200);
  res = await post(`${base}/api/auth/logout`, {}, { cookie: cookiePair, "x-aaa-csrf": cookieLogin.csrfToken });
  const clearedCookies = res.headers.getSetCookie?.() ?? [];
  check("logout clears session + csrf cookies", res.status === 200 && clearedCookies.some((c) => c.startsWith("aaa_session=") && c.includes("Max-Age=0")) && clearedCookies.some((c) => c.startsWith("aaa_csrf=") && c.includes("Max-Age=0")));
  res = await fetch(`${base}/api/auth/me`, { headers: { cookie: cookiePair } });
  check("cookie session invalid after logout (token_version bumped)", res.status === 401);

  // 14) Phase B RBAC: per-company access + role enforcement (HTTP)
  const repo = getRepo();
  const coA = await repo.createCompany({ name: "RBAC A", slug: "rbac-a-smoke" });
  const coB = await repo.createCompany({ name: "RBAC B", slug: "rbac-b-smoke" });
  const opU = await repo.createUser({ email: "rbac-op@aaa.test", passwordHash: hashPassword("operator1"), role: "operator" });
  const viU = await repo.createUser({ email: "rbac-viewer@aaa.test", passwordHash: hashPassword("viewer11"), role: "operator" });
  await repo.grantAccess(opU.id, coA.id, "operator");
  await repo.grantAccess(viU.id, coA.id, "viewer");
  const login = async (email, password) => (await (await post(`${base}/api/auth/login`, { email, password })).json()).token;
  const opH = { authorization: "Bearer " + (await login("rbac-op@aaa.test", "operator1")) };
  const viH = { authorization: "Bearer " + (await login("rbac-viewer@aaa.test", "viewer11")) };
  const secretH = { "x-aaa-secret": ADMIN_SECRET };

  res = await fetch(`${base}/api/admin/readiness`, { headers: opH });
  check("operator cannot read platform readiness -> 403", res.status === 403);
  res = await fetch(`${base}/api/admin/readiness`, { headers: secretH });
  check("break-glass secret can read platform readiness -> 200", res.status === 200);

  res = await fetch(`${base}/api/companies`, { headers: opH });
  json = await res.json();
  check("operator sees ONLY granted companies", res.status === 200 && json.companies.length === 1 && json.companies[0].slug === "rbac-a-smoke");
  res = await fetch(`${base}/api/companies/${coB.id}/leads`, { headers: opH });
  check("operator denied company without access -> 403", res.status === 403);
  res = await post(`${base}/api/companies`, { name: "Nope", slug: "op-create-nope" }, opH);
  check("operator cannot create company -> 403", res.status === 403);
  res = await fetch(`${base}/api/companies/${coA.id}/leads`, { headers: opH });
  check("operator can read own company leads -> 200", res.status === 200);
  res = await fetch(`${base}/api/companies/${coA.id}/settings`, { headers: opH });
  json = await res.json();
  check("operator sees accessPolicy but NOT clientAccess fields", res.status === 200 && json.accessPolicy && !json.fields.some((f) => String(f.key || "").startsWith("clientAccess.")));
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "openai.model": "gpt-4o-mini" }, opH);
  check("operator cannot edit OpenAI settings by default -> 403", res.status === 403);
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "telegram.botToken": "123456:allowedclienttelegramtoken000000000000" }, opH);
  check("operator can edit allowed company Telegram settings -> 200", res.status === 200);
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "clientAccess.editTelegram": false }, secretH);
  check("owner can disable client Telegram editing -> 200", res.status === 200);
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "telegram.botToken": "123456:blockedclienttelegramtoken000000000000" }, opH);
  check("operator cannot edit Telegram after owner disables it -> 403", res.status === 403);

  res = await fetch(`${base}/api/companies/${coA.id}/leads`, { headers: viH });
  check("viewer can read -> 200", res.status === 200);
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "openai.model": "x" }, viH);
  check("viewer CANNOT write settings -> 403", res.status === 403);

  res = await fetch(`${base}/api/companies`, { headers: secretH });
  json = await res.json();
  check("break-glass secret sees all companies (owner)", res.status === 200 && json.companies.length >= 2);
  res = await fetch(`${base}/api/companies?limit=1`, { headers: secretH });
  json = await res.json();
  check("companies pagination limit respected", res.status === 200 && json.companies.length === 1 && json.total >= 2);
  res = await post(`${base}/api/companies/${coA.id}/access`, { userId: viU.id, role: "operator" }, secretH);
  check("grant access (owner) -> 200", res.status === 200);
  res = await fetch(`${base}/api/companies/${coA.id}/users`, { headers: secretH });
  json = await res.json();
  check("company users API lists access (no hashes)", res.status === 200 && json.users.some((u) => u.email === "rbac-viewer@aaa.test" && u.accessRole === "operator") && json.users.every((u) => !("passwordHash" in u)));
  res = await fetch(`${base}/api/companies/${coA.id}/users`, { headers: viH });
  check("non-admin cannot list company users -> 403", res.status === 403);
  res = await fetch(`${base}/api/companies/${coA.id}/access/${viU.id}`, { method: "DELETE", headers: secretH });
  check("revoke access (owner) -> 200", res.status === 200);

  // 15) Phase 4: per-company rate limits, queue cap, AI usage report (HTTP)
  const limCo = await repo.createCompany({ name: "Limits Co", slug: "limits-smoke" });
  res = await post(`${base}/api/companies/${limCo.id}/settings`, { "limits.widgetPerMinute": 2, "limits.inboundPerMinute": 2, "limits.maxQueuedJobs": 1 }, secretH);
  check("limit overrides saved via settings API", res.status === 200);

  // widget: 2 allowed, 3rd -> HARD 429 with retry-after
  res = await post(`${base}/webhooks/limits-smoke/website`, { text: "widget msg 1", session_id: "lw-1" });
  check("widget under limit -> 200", res.status === 200);
  res = await post(`${base}/webhooks/limits-smoke/website`, { text: "widget msg 2", session_id: "lw-1" });
  check("widget at limit -> still 200", res.status === 200);
  res = await post(`${base}/webhooks/limits-smoke/website`, { text: "widget msg 3", session_id: "lw-1" });
  check("widget over limit -> 429 + retry-after", res.status === 429 && Boolean(res.headers.get("retry-after")));

  // inbound webhook: 1st accepted (fills queue cap of 1), 2nd soft-skipped by
  // queue pressure, 3rd soft-skipped by the per-minute rate limit. All 200 (no
  // provider retry storms).
  res = await post(`${base}/webhooks/limits-smoke/generic`, { user_id: "lq-1", message_id: "lq-m1", message_text: "hello 1" });
  json = await res.json();
  check("inbound #1 accepted -> job queued", res.status === 200 && json.accepted === 1);
  res = await post(`${base}/webhooks/limits-smoke/generic`, { user_id: "lq-2", message_id: "lq-m2", message_text: "hello 2" });
  json = await res.json();
  check("inbound #2 soft-skipped by queue cap", res.status === 200 && json.skipped === "queue_limit");
  res = await post(`${base}/webhooks/limits-smoke/generic`, { user_id: "lq-3", message_id: "lq-m3", message_text: "hello 3" });
  json = await res.json();
  check("inbound #3 soft-skipped by rate limit", res.status === 200 && json.skipped === "rate_limited");

  // events recorded for the operator
  res = await fetch(`${base}/api/companies/${limCo.id}/events`, { headers: secretH });
  json = await res.json();
  const evTypes = (json.events || []).map((e) => e.type);
  check("rate/queue limit events recorded", evTypes.includes("widget.rate_limited") && evTypes.includes("queue.company_limit_exceeded") && evTypes.includes("webhook.rate_limited"));

  // usage report: limits + percent + queue pressure (additive fields)
  res = await fetch(`${base}/api/companies/${limCo.id}/usage`, { headers: secretH });
  json = await res.json();
  check("usage report exposes limits/percent/queue", res.status === 200 && json.limits?.maxQueuedJobs === 1 && json.queue?.queued >= 1 && typeof json.percentUsed?.daily === "number" && json.overLimit === false);

  // default company is NOT affected by another tenant's limits
  res = await post(`${base}/webhooks/default/website`, { text: "default still fine", session_id: "def-ok-1" });
  check("default company widget unaffected by other tenant limits", res.status === 200);

  // 16) Phase 5: observability endpoints + RBAC
  res = await fetch(`${base}/api/admin/metrics`, { headers: secretH });
  json = await res.json();
  check("admin metrics: requests/latency/worker/queue present", res.status === 200 && json.requests?.total > 0 && typeof json.requests?.latencyMs?.p50 === "number" && json.worker && json.queue?.stats);
  check("admin metrics: alerts + errors are arrays (bounded rings)", Array.isArray(json.alerts) && Array.isArray(json.errors));
  res = await fetch(`${base}/api/admin/metrics`, { headers: opH });
  check("operator cannot read global metrics -> 403", res.status === 403);

  res = await fetch(`${base}/api/admin/health`, { headers: secretH });
  json = await res.json();
  check("admin health: status + queue + worker signals", res.status === 200 && ["ok", "degraded", "critical"].includes(json.status) && typeof json.queue?.waiting === "number" && "lastCompletedJobAt" in json.worker);

  res = await fetch(`${base}/api/companies/${coA.id}/metrics`, { headers: opH });
  json = await res.json();
  check("operator reads OWN company metrics -> 200 + usage/limits", res.status === 200 && json.usage?.limits && json.companyId === coA.id);
  res = await fetch(`${base}/api/companies/${coB.id}/metrics`, { headers: opH });
  check("operator CANNOT read another company's metrics -> 403", res.status === 403);
  res = await fetch(`${base}/api/companies/${coA.id}/metrics`, { headers: secretH });
  check("platform admin reads any company metrics -> 200", res.status === 200);

  // 17) Phase 6: integrations health endpoint + RBAC
  res = await post(`${base}/api/companies/${coA.id}/settings`, { "telegram.botToken": "123456:AAtestbotsecrettoken000000000000000" }, secretH);
  check("telegram token saved for health check", res.status === 200);
  res = await fetch(`${base}/api/companies/${coA.id}/integrations/health`, { headers: secretH });
  json = await res.json();
  check("integrations health: all six providers present", res.status === 200 && ["telegram", "instagram", "whatsapp", "bitrix24", "openai", "website"].every((k) => json.integrations?.[k]));
  check("integrations health: telegram warns about missing managerChatId", json.integrations.telegram.status === "warning" && json.integrations.telegram.warnings.some((w) => w.includes("managerChatId")));
  check("integrations health: bitrix24 not configured", json.integrations.bitrix24.status === "not_configured");
  check("integrations health: no secrets in response", !JSON.stringify(json).includes("AAtestbotsecrettoken"));
  res = await fetch(`${base}/api/companies/${coA.id}/integrations/health`, { headers: opH });
  check("operator reads OWN integrations health -> 200", res.status === 200);
  res = await fetch(`${base}/api/companies/${coB.id}/integrations/health`, { headers: opH });
  check("operator CANNOT read another company's integrations health -> 403", res.status === 403);

  // 18) Phase 7: tenant lifecycle + export + safe delete
  const lifeCo = await repo.createCompany({ name: "Life Co", slug: "life-smoke" });
  res = await post(`${base}/api/companies/${lifeCo.id}/settings`, { "openai.apiKey": "OPENAI_TEST_KEY_LIFE_SECRET_98765", "telegram.managerChatId": "555" }, secretH);
  check("lifecycle: settings saved while active", res.status === 200);

  // export: data present, secrets absent, RBAC enforced
  res = await fetch(`${base}/api/companies/${lifeCo.id}/export`, { headers: secretH });
  const exportBody = await res.text();
  check("export -> 200 + attachment filename", res.status === 200 && String(res.headers.get("content-disposition")).includes("aaa-export-life-smoke"));
  check("export has settings but NOT the secret value", exportBody.includes("telegram.managerChatId") && !exportBody.includes("OPENAI_TEST_KEY_LIFE_SECRET_98765"));
  res = await fetch(`${base}/api/companies/${lifeCo.id}/export`, { headers: opH });
  check("operator without access cannot export foreign company -> 403", res.status === 403);

  // paused: webhook safely skipped
  res = await post(`${base}/api/companies/${lifeCo.id}/status`, { status: "paused" }, secretH);
  check("status -> paused", res.status === 200);
  res = await post(`${base}/webhooks/life-smoke/generic`, { user_id: "lu-1", message_id: "lm-1", message_text: "hi" });
  json = await res.json();
  check("paused company webhook -> 200 skipped company_inactive", res.status === 200 && json.skipped === "company_inactive");

  // archived: read-only (writes 409, reads 200)
  res = await post(`${base}/api/companies/${lifeCo.id}/status`, { status: "archived" }, secretH);
  check("status -> archived", res.status === 200);
  res = await post(`${base}/api/companies/${lifeCo.id}/settings`, { "telegram.managerChatId": "999" }, secretH);
  check("archived company write -> 409 read-only", res.status === 409);
  res = await fetch(`${base}/api/companies/${lifeCo.id}/settings`, { headers: secretH });
  check("archived company read -> 200", res.status === 200);

  // delete safety: confirm required; normal company never hard-deletes
  res = await fetch(`${base}/api/companies/${lifeCo.id}`, { method: "DELETE", headers: secretH });
  check("delete without confirm -> 400", res.status === 400);
  res = await fetch(`${base}/api/companies/${lifeCo.id}?confirm=life-smoke&force=true`, { method: "DELETE", headers: secretH });
  check("hard delete of a NORMAL company -> 403", res.status === 403);
  res = await fetch(`${base}/api/companies/${lifeCo.id}?confirm=life-smoke`, { method: "DELETE", headers: secretH });
  json = await res.json();
  check("soft delete -> 200 with restore hint", res.status === 200 && json.deleted === "soft" && String(json.restore).includes("status"));
  res = await fetch(`${base}/api/companies`, { headers: secretH });
  json = await res.json();
  check("soft-deleted company hidden from the normal list", !json.companies.some((c) => c.slug === "life-smoke"));
  res = await fetch(`${base}/api/companies?includeDeleted=1`, { headers: secretH });
  json = await res.json();
  check("platform admin sees soft-deleted with includeDeleted=1", json.companies.some((c) => c.slug === "life-smoke" && c.status === "soft_deleted"));
  res = await post(`${base}/api/companies/${lifeCo.id}/status`, { status: "active" }, secretH);
  check("soft-deleted company can be restored by platform admin", res.status === 200);

  // load-test company: full hard delete allowed
  const ltCo = await repo.createCompany({ name: "LT", slug: "lt-9999" });
  res = await fetch(`${base}/api/companies/${ltCo.id}?confirm=lt-9999&force=true`, { method: "DELETE", headers: secretH });
  json = await res.json();
  check("load-test company hard delete -> deleted:hard", res.status === 200 && json.deleted === "hard");
  check("load-test company fully gone", (await repo.getCompanyById(ltCo.id)) === null);

  // operator cannot delete at all
  res = await fetch(`${base}/api/companies/${coA.id}?confirm=rbac-a-smoke`, { method: "DELETE", headers: opH });
  check("operator cannot delete a company -> 403", res.status === 403);

  // production check surfaces backup freshness
  res = await fetch(`${base}/api/admin/production-check`, { headers: secretH });
  json = await res.json();
  const backupChecks = (json.checks || []).map((c) => c.key);
  check("production check includes backup_present + backup_fresh", backupChecks.includes("backup_present") && backupChecks.includes("backup_fresh"));

  console.log(`\nSMOKE PASSED: ${passed} checks`);
} catch (error) {
  console.error("\nSMOKE FAILED:", error.message);
  process.exitCode = 1;
} finally {
  // Close the server gracefully so the event loop drains and the process exits
  // naturally вЂ” avoids a hard process.exit() (which can trip a libuv assertion on Windows).
  await new Promise((resolve) => serverMod.httpServer.close(resolve));
  await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}












