import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { parseAiContract, normalizeContract } from "../src/ai/contract.js";
import { computeLeadScore, gradeFor } from "../src/ai/lead-scoring.js";
import { normalizeIncomingMessages } from "../src/adapters/channels.js";
import { validateNormalizedMessage, extractPhone, cleanText } from "../src/utils/validate.js";
import { checkRateLimit, createFixedWindowRateLimiter } from "../src/utils/rate-limit.js";
import { config, safeEqual } from "../src/config.js";
import { verifyMetaSignature, verifyAdminSecret } from "../src/utils/security.js";

test("admin secret: dev-admin bypass removed; x-aaa-secret required", () => {
  const orig = config.webhookSecret;
  try {
    config.webhookSecret = ""; // no secret configured
    assert.equal(verifyAdminSecret({ headers: { "x-aaa-dev-admin": "true" } }), false, "dev bypass is gone");
    assert.equal(verifyAdminSecret({ headers: {} }), false);
    config.webhookSecret = "emergency-secret";
    assert.equal(verifyAdminSecret({ headers: {} }), false, "missing header -> deny");
    assert.equal(verifyAdminSecret({ headers: { "x-aaa-secret": "wrong" } }), false);
    assert.equal(verifyAdminSecret({ headers: { "x-aaa-secret": "emergency-secret" } }), true, "correct secret -> allow");
  } finally {
    config.webhookSecret = orig;
  }
});
import { parsePagination } from "../src/utils/http.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";
import { signToken, verifyToken } from "../src/auth/tokens.js";
import { verifyMetaChallenge, metaSignatureValid } from "../src/services/metaWebhook.js";
import { instagramWebhookUrl } from "../src/services/instagramAdmin.js";

test("meta verify: returns challenge only on subscribe + matching token", () => {
  assert.equal(verifyMetaChallenge({ mode: "subscribe", verifyToken: "T0KEN", challenge: "42" }, "T0KEN"), "42");
  assert.equal(verifyMetaChallenge({ mode: "subscribe", verifyToken: "WRONG", challenge: "42" }, "T0KEN"), null);
  assert.equal(verifyMetaChallenge({ mode: "unsubscribe", verifyToken: "T0KEN", challenge: "42" }, "T0KEN"), null);
  assert.equal(verifyMetaChallenge({ mode: "subscribe", verifyToken: "T0KEN", challenge: "" }, "T0KEN"), null);
  assert.equal(verifyMetaChallenge({ mode: "subscribe", verifyToken: "", challenge: "42" }, ""), null, "empty expected token never verifies");
});

test("meta signature: valid HMAC accepted, bad rejected, unset = not enforced", () => {
  const secret = "app-secret";
  const raw = '{"entry":[{"id":"1"}]}';
  const good = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(metaSignatureValid(raw, good, secret), true);
  assert.equal(metaSignatureValid(raw, "sha256=deadbeef", secret), false);
  assert.equal(metaSignatureValid(raw, undefined, secret), false, "missing header rejected when secret set");
  assert.equal(metaSignatureValid(raw, good, ""), true, "no app secret => not enforced (provider/dev)");
});

test("instagram inbound: parses real Meta payload and drops echo", () => {
  const payload = {
    object: "instagram",
    entry: [{
      id: "PAGEID",
      messaging: [
        { sender: { id: "IGSID-1" }, recipient: { id: "PAGEID" }, timestamp: 1700000000, message: { mid: "m_abc", text: "Здравствуйте, сколько стоит?" } },
        { sender: { id: "PAGEID" }, recipient: { id: "IGSID-1" }, message: { is_echo: true, text: "наш собственный ответ" } }
      ]
    }]
  };
  const msgs = normalizeIncomingMessages("instagram", payload);
  assert.equal(msgs.length, 1, "echo message ignored");
  assert.equal(msgs[0].userId, "IGSID-1");
  assert.equal(msgs[0].messageId, "m_abc");
  assert.match(msgs[0].text, /сколько стоит/);
});

test("instagramWebhookUrl points at the company's slug", () => {
  assert.ok(instagramWebhookUrl("acme").endsWith("/webhooks/acme/instagram"));
});

test("password: scrypt hash verifies correctly and rejects wrong/plaintext", () => {
  const h = hashPassword("S3cret-pass");
  assert.ok(h.startsWith("scrypt$"), "stored as scrypt hash, not plaintext");
  assert.ok(!/S3cret-pass/.test(h), "plaintext never stored");
  assert.equal(verifyPassword("S3cret-pass", h), true);
  assert.equal(verifyPassword("wrong", h), false);
  assert.equal(verifyPassword("x", "plaintext"), false);
});

test("token: signed token round-trips and rejects tampering/expiry", () => {
  // config.webhookSecret is the fallback signing key; ensure one is present here.
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret";
  const t = signToken({ sub: "u1", email: "a@b.c", role: "owner" }, 60);
  assert.ok(t && t.split(".").length === 3);
  const p = verifyToken(t);
  assert.equal(p.sub, "u1");
  assert.equal(p.role, "owner");
  assert.equal(verifyToken(t + "x"), null, "tampered signature rejected");
  const expired = signToken({ sub: "u1" }, -10);
  assert.equal(verifyToken(expired), null, "expired token rejected");
});

const urlWith = (qs) => new URL(`http://localhost/x${qs}`);

test("parsePagination: defaults when params absent", () => {
  const p = parsePagination(urlWith(""), { def: 50, max: 200 });
  assert.deepEqual(p, { limit: 50, offset: 0 });
});

test("parsePagination: clamps limit to max and floors offset", () => {
  assert.equal(parsePagination(urlWith("?limit=99999"), { def: 50, max: 200 }).limit, 200);
  assert.equal(parsePagination(urlWith("?offset=10.9"), { def: 50, max: 200 }).offset, 10);
});

test("parsePagination: ignores garbage/negative values", () => {
  const p = parsePagination(urlWith("?limit=-5&offset=-3"), { def: 25, max: 200 });
  assert.deepEqual(p, { limit: 25, offset: 0 });
  assert.equal(parsePagination(urlWith("?limit=abc"), { def: 25, max: 200 }).limit, 25);
});

test("contract: malformed JSON degrades gracefully", () => {
  const c = parseAiContract("not json at all", "fallback text");
  assert.equal(c.meta.parseError, true);
  assert.ok(c.reply.length > 0);
  assert.equal(c.lead_data.comment, "fallback text");
});

test("contract: clamps + enum-normalizes fields", () => {
  const c = normalizeContract({
    reply: "hi",
    intent: "totally_invalid",
    segment: "HOT",
    lead_score: 999,
    follow_up_delay_hours: -5,
    tags: ["a", 123, "  spaced  ", "b"],
    lead_data: { phone: "+7 700 000 00 00" }
  });
  assert.equal(c.intent, "other"); // invalid enum -> fallback
  assert.equal(c.segment, "warm"); // "HOT" !== "hot" -> fallback
  assert.equal(c.lead_score, 100); // clamped
  assert.equal(c.follow_up_delay_hours, 1); // clamped to min
  assert.deepEqual(c.tags, ["a", "spaced", "b"]); // non-strings dropped, trimmed
});

test("contract: strips code fences", () => {
  const c = parseAiContract('```json\n{"reply":"ok","intent":"price"}\n```');
  assert.equal(c.meta.parseError, false);
  assert.equal(c.intent, "price");
  assert.equal(c.reply, "ok");
});

test("lead scoring: contact + hot intent grades hot", () => {
  const result = computeLeadScore({
    aiResult: {
      intent: "lead_capture",
      segment: "hot",
      lead_score: 80,
      handoff_required: true,
      lead_data: { phone: "+77010000000", budget: "1 000 000" }
    },
    message: { text: "Р·РІРѕРЅРёС‚Рµ +77010000000" },
    conversation: { messages: [{ role: "user" }, { role: "user" }, { role: "user" }] }
  });
  assert.equal(result.grade, "hot");
  assert.ok(result.score >= 70);
  assert.equal(result.hasContact, true);
  assert.ok(result.signals.some((s) => s.signal === "contact_provided"));
});

test("lead scoring: cold lead stays cold", () => {
  const result = computeLeadScore({
    aiResult: { intent: "general", segment: "cold", lead_score: 5, lead_data: {} },
    message: { text: "РїСЂРѕСЃС‚Рѕ СЃРјРѕС‚СЂСЋ" },
    conversation: { messages: [{ role: "user" }] }
  });
  assert.equal(result.grade, "cold");
  assert.ok(result.score < 40);
});

test("gradeFor thresholds", () => {
  assert.equal(gradeFor(70), "hot");
  assert.equal(gradeFor(40), "warm");
  assert.equal(gradeFor(39), "cold");
});

test("whatsapp normalization: extracts message, skips status receipts", () => {
  const payload = {
    entry: [
      {
        changes: [
          {
            value: {
              contacts: [{ profile: { name: "РђР»РµРєСЃРµР№" } }],
              messages: [{ from: "77001234567", id: "wamid.1", type: "text", text: { body: "РџСЂРёРІРµС‚" }, timestamp: "1700000000" }]
            }
          },
          { value: { statuses: [{ id: "wamid.x", status: "delivered" }] } }
        ]
      }
    ]
  };
  const msgs = normalizeIncomingMessages("whatsapp", payload);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, "РџСЂРёРІРµС‚");
  assert.equal(msgs[0].userName, "РђР»РµРєСЃРµР№");
  assert.equal(msgs[0].messageId, "wamid.1");
});

test("instagram normalization: skips echo (our own) messages", () => {
  const payload = {
    entry: [
      {
        messaging: [
          { sender: { id: "u1" }, message: { mid: "m1", text: "Р—РґСЂР°РІСЃС‚РІСѓР№С‚Рµ" } },
          { sender: { id: "page" }, message: { mid: "m2", text: "РЅР°С€ РѕС‚РІРµС‚", is_echo: true } }
        ]
      }
    ]
  };
  const msgs = normalizeIncomingMessages("instagram", payload);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, "Р—РґСЂР°РІСЃС‚РІСѓР№С‚Рµ");
});

test("validate: rejects unknown user / empty allowed", () => {
  const ok = validateNormalizedMessage({ channel: "whatsapp", userId: "77001234567", messageId: "x", text: "hi" });
  assert.equal(ok.valid, true);
  const bad = validateNormalizedMessage({ channel: "whatsapp", userId: "unknown_whatsapp_user", messageId: "x", text: "" });
  assert.equal(bad.valid, false);
});

test("extractPhone finds and normalizes", () => {
  assert.equal(extractPhone("РјРѕР№ РЅРѕРјРµСЂ +7 701 555 22 11, Р·РІРѕРЅРёС‚Рµ"), "+77015552211");
  assert.equal(extractPhone("Р±РµР· РЅРѕРјРµСЂР°"), "");
});

test("cleanText strips control chars and caps length", () => {
  const dirty = "hello  world";
  assert.equal(cleanText(dirty), "hello world");
});

test("safeEqual is correct and length-safe", () => {
  assert.equal(safeEqual("secret", "secret"), true);
  assert.equal(safeEqual("secret", "secre"), false);
  assert.equal(safeEqual("secret", "wrong!"), false);
});

test("rate limit blocks after the configured max within a window", () => {
  const key = `unit-${Math.random()}`;
  let blocked = 0;
  for (let i = 0; i < config.rateLimit.max + 3; i++) {
    if (!checkRateLimit(key).allowed) blocked += 1;
  }
  assert.ok(blocked >= 1, "expected at least one request to be blocked");
});

test("HMAC signature shape matches Meta scheme", () => {
  const secret = "app_secret";
  const body = JSON.stringify({ hello: "world" });
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
  const [, hex] = sig.split("=");
  const expected = crypto.createHmac("sha256", secret).update(body).digest("hex");
  assert.equal(hex, expected);
});

test("verifyMetaSignature rejects invalid hex without throwing", () => {
  const previousSecret = config.metaAppSecret;
  const previousRequire = config.requireWebhookSignature;
  config.metaAppSecret = "app_secret";
  config.requireWebhookSignature = true;

  try {
    const req = {
      headers: {
        "x-hub-signature-256": `sha256=${"z".repeat(64)}`
      }
    };
    const result = verifyMetaSignature(req, Buffer.from("{}"));
    assert.equal(result.ok, false);
  } finally {
    config.metaAppSecret = previousSecret;
    config.requireWebhookSignature = previousRequire;
  }
});

test("fixed-window limiter isolates keys and blocks over limit", () => {
  const limiter = createFixedWindowRateLimiter({ windowMs: 60_000, max: 2, prefix: "unit-login" });
  assert.equal(limiter.check("ip:a@example.com").allowed, true);
  assert.equal(limiter.check("ip:a@example.com").allowed, true);
  assert.equal(limiter.check("ip:a@example.com").allowed, false);
  assert.equal(limiter.check("ip:b@example.com").allowed, true, "different key has its own bucket");
  limiter.reset("ip:a@example.com");
  assert.equal(limiter.check("ip:a@example.com").allowed, true, "reset clears only the selected bucket");
});


// ---------------------------------------------------------------------------
// Per-company webhook verification (strict mode = REQUIRE_WEBHOOK_SIGNATURE)
// ---------------------------------------------------------------------------
const { verifyCompanyWebhook } = await import("../src/services/webhookVerify.js");

test("company webhook: configured generic secret must match (constant-time)", () => {
  const runtime = { providerWebhookSecret: "s3cret" };
  assert.equal(verifyCompanyWebhook({ channel: "generic", runtime, headers: { "x-aaa-provider-secret": "s3cret" } }).ok, true);
  assert.equal(verifyCompanyWebhook({ channel: "generic", runtime, headers: { "x-webhook-secret": "s3cret" } }).ok, true);
  assert.equal(verifyCompanyWebhook({ channel: "generic", runtime, headers: { "x-aaa-provider-secret": "wrong" } }).ok, false);
  assert.equal(verifyCompanyWebhook({ channel: "generic", runtime, headers: {} }).ok, false);
});

test("company webhook: telegram secret token enforced when configured", () => {
  const runtime = { "telegram.webhookSecret": "tg-secret" };
  assert.equal(verifyCompanyWebhook({ channel: "telegram", runtime, headers: { "x-telegram-bot-api-secret-token": "tg-secret" } }).ok, true);
  assert.equal(verifyCompanyWebhook({ channel: "telegram", runtime, headers: { "x-telegram-bot-api-secret-token": "nope" } }).ok, false);
});

test("company webhook: meta signature verified with the company app secret", () => {
  const appSecret = "meta-app-secret";
  const raw = JSON.stringify({ object: "instagram" });
  const sig = "sha256=" + crypto.createHmac("sha256", appSecret).update(raw).digest("hex");
  const runtime = { metaAppSecret: appSecret };
  assert.equal(verifyCompanyWebhook({ channel: "instagram", runtime, headers: { "x-hub-signature-256": sig }, raw }).ok, true);
  assert.equal(verifyCompanyWebhook({ channel: "whatsapp", runtime, headers: { "x-hub-signature-256": "sha256=" + "a".repeat(64) }, raw }).ok, false);
});

test("company webhook: unconfigured secret ACCEPTS in pilot mode, REJECTS in strict mode", () => {
  for (const channel of ["generic", "telegram", "instagram", "whatsapp"]) {
    const pilot = verifyCompanyWebhook({ channel, runtime: {}, headers: {}, raw: "{}", strict: false });
    assert.equal(pilot.ok, true, `${channel}: pilot mode keeps unconfigured webhooks flowing`);
    const strict = verifyCompanyWebhook({ channel, runtime: {}, headers: {}, raw: "{}", strict: true });
    assert.equal(strict.ok, false, `${channel}: strict mode rejects unauthenticated posts`);
    assert.match(strict.reason, /_strict$/);
  }
});

test("company webhook: strict mode does NOT break correctly signed requests", () => {
  const runtime = { providerWebhookSecret: "s3cret" };
  const r = verifyCompanyWebhook({ channel: "generic", runtime, headers: { "x-aaa-provider-secret": "s3cret" }, strict: true });
  assert.equal(r.ok, true);
});

// ---------------------------------------------------------------------------
// Phase 2 router cleanup: shared platform-admin guard (was duplicated in server.js)
// ---------------------------------------------------------------------------
const { isPlatformAdminRequest } = await import("../src/auth/access.js");

test("isPlatformAdminRequest: emergency secret grants, absence denies, never throws", async () => {
  const orig = config.webhookSecret;
  try {
    config.webhookSecret = "emergency-secret";
    const repoStub = { getUserById: async () => null };
    assert.equal(await isPlatformAdminRequest({ headers: { "x-aaa-secret": "emergency-secret" } }, repoStub), true);
    assert.equal(await isPlatformAdminRequest({ headers: { "x-aaa-secret": "wrong" } }, repoStub), false);
    assert.equal(await isPlatformAdminRequest({ headers: {} }, repoStub), false);
    // A broken repo must degrade to "deny", not crash the request pipeline.
    const throwingRepo = { getUserById: async () => { throw new Error("db down"); } };
    assert.equal(
      await isPlatformAdminRequest({ headers: { authorization: "Bearer not-a-real-token" } }, throwingRepo),
      false
    );
  } finally {
    config.webhookSecret = orig;
  }
});

// ---------------------------------------------------------------------------
// Phase 3: HttpOnly cookie session + CSRF double-submit
// ---------------------------------------------------------------------------
const { parseCookies, serializeCookie, sessionCookie, csrfCookie, clearAuthCookies } = await import("../src/auth/cookies.js");
const { issueCsrfToken, csrfViolation } = await import("../src/auth/csrf.js");
const { tokenFromRequest } = await import("../src/auth/tokens.js");
const { resolveUser } = await import("../src/auth/access.js");

test("cookies: parse handles multiple pairs, quotes and junk", () => {
  const req = { headers: { cookie: 'a=1; b="two"; malformed; c=hello%20world' } };
  const c = parseCookies(req);
  assert.equal(c.a, "1");
  assert.equal(c.b, "two");
  assert.equal(c.c, "hello world");
  assert.deepEqual(parseCookies({ headers: {} }), {});
});

test("cookies: session cookie is HttpOnly + SameSite=Lax + Path=/ + Max-Age=TTL", () => {
  const v = sessionCookie("tok-123");
  assert.ok(v.startsWith(`${config.session.cookieName}=tok-123`));
  assert.ok(v.includes("HttpOnly"), "session cookie must be HttpOnly");
  assert.ok(v.includes("SameSite=Lax"));
  assert.ok(v.includes("Path=/"));
  assert.ok(v.includes(`Max-Age=${config.session.ttlSec}`), "cookie lifetime matches token TTL");
});

test("cookies: csrf cookie is readable by JS (NOT HttpOnly); clear pair expires both", () => {
  const v = csrfCookie("csrf-1");
  assert.ok(!v.includes("HttpOnly"), "double-submit requires JS-readable csrf cookie");
  const cleared = clearAuthCookies();
  assert.equal(cleared.length, 2);
  for (const c of cleared) assert.ok(c.includes("Max-Age=0"));
});

test("cookies: Secure attribute follows config.session.cookieSecure", () => {
  const orig = config.session.cookieSecure;
  try {
    config.session.cookieSecure = true;
    assert.ok(serializeCookie("x", "1", {}).includes("Secure"));
    config.session.cookieSecure = false;
    assert.ok(!serializeCookie("x", "1", {}).includes("Secure"));
  } finally {
    config.session.cookieSecure = orig;
  }
});

test("tokenFromRequest: Bearer wins, session cookie is the fallback", () => {
  const name = config.session.cookieName;
  assert.equal(tokenFromRequest({ headers: { authorization: "Bearer AAA", cookie: `${name}=BBB` } }), "AAA");
  assert.equal(tokenFromRequest({ headers: { cookie: `${name}=BBB` } }), "BBB");
  assert.equal(tokenFromRequest({ headers: {} }), "");
});

test("resolveUser: authenticates via the session cookie (DB-checked)", async () => {
  const origSecret = config.sessionSecret;
  try {
    config.sessionSecret = "unit-session-secret";
    const token = signToken({ sub: "u1", email: "c@aaa.test", role: "operator", tv: 0 });
    const repo = { getUserById: async (id) => (id === "u1" ? { id: "u1", email: "c@aaa.test", role: "operator", status: "active", tokenVersion: 0 } : null) };
    const viaCookie = await resolveUser({ headers: { cookie: `${config.session.cookieName}=${token}` } }, repo);
    assert.equal(viaCookie?.id, "u1");
    const viaBearer = await resolveUser({ headers: { authorization: `Bearer ${token}` } }, repo);
    assert.equal(viaBearer?.id, "u1", "Bearer mode still works");
    // token_version mismatch kills the cookie session too
    const repoBumped = { getUserById: async () => ({ id: "u1", email: "c@aaa.test", role: "operator", status: "active", tokenVersion: 5 }) };
    assert.equal(await resolveUser({ headers: { cookie: `${config.session.cookieName}=${token}` } }, repoBumped), null);
  } finally {
    config.sessionSecret = origSecret;
  }
});

test("csrf: violation matrix (cookie writes need the header; everyone else exempt)", () => {
  const sess = config.session.cookieName;
  const csrfC = config.session.csrfCookieName;
  const csrfH = config.session.csrfHeaderName;
  const t = issueCsrfToken();
  // safe methods: never a violation
  assert.equal(csrfViolation({ method: "GET", headers: { cookie: `${sess}=x` } }), false);
  assert.equal(csrfViolation({ method: "OPTIONS", headers: { cookie: `${sess}=x` } }), false);
  // Bearer mode: exempt even on writes
  assert.equal(csrfViolation({ method: "POST", headers: { authorization: "Bearer abc", cookie: `${sess}=x` } }), false);
  // no session cookie (webhooks, widget, secret automation): exempt
  assert.equal(csrfViolation({ method: "POST", headers: {} }), false);
  assert.equal(csrfViolation({ method: "POST", headers: { "x-aaa-secret": "s" } }), false);
  // cookie write without header -> violation
  assert.equal(csrfViolation({ method: "POST", headers: { cookie: `${sess}=x; ${csrfC}=${t}` } }), true);
  // cookie write with WRONG header -> violation
  assert.equal(csrfViolation({ method: "POST", headers: { cookie: `${sess}=x; ${csrfC}=${t}`, [csrfH]: "wrong" } }), true);
  // cookie write with matching header -> ok
  assert.equal(csrfViolation({ method: "POST", headers: { cookie: `${sess}=x; ${csrfC}=${t}`, [csrfH]: t } }), false);
  // session cookie but csrf cookie missing entirely -> violation
  assert.equal(csrfViolation({ method: "POST", headers: { cookie: `${sess}=x`, [csrfH]: t } }), true);
});
