/**
 * Multi-tenant foundation tests (memory driver — no external services).
 * Covers: company creation, isolation, per-company knowledge/settings/secrets,
 * webhook company resolution, per-company dedup, queue enqueue + worker process,
 * retry/dead-letter, usage counters.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryRepo } from "../src/repositories/memoryRepo.js";
import { _setRepo } from "../src/repositories/index.js";
import { saveCompanyConfig, readCompanyConfig, resolveCompanyRuntime, companyReadiness } from "../src/services/companyConfig.js";
import { resolveCompany } from "../src/tenancy/resolveCompany.js";
import { drainQueue, registerHandler } from "../src/worker/runner.js";
import { processInbound } from "../src/worker/processInbound.js";
import { compileSystemPrompt, matchAssistant, generateCompanyReply } from "../src/services/companyAi.js";
import { dryRunInbound } from "../src/services/aiLab.js";
import { companyPilotReadiness, platformReadiness, invalidateReadinessCache } from "../src/services/pilotReadiness.js";
import { getCompanyBundle, invalidateCompanyCache, _cacheStats, _setTtlForTest, _resetTtlForTest } from "../src/services/companyRuntimeCache.js";
import { telegramWebhookUrl } from "../src/services/telegramAdmin.js";
import { isLoadTestSlug } from "../tools/cleanup-loadtest.mjs";
import { sendChannelReply } from "../src/services/companySenders.js";
import { normalizeIncomingMessages } from "../src/adapters/channels.js";
import { resolveUser, authContext, effectiveCompanyRole, isPlatformAdmin } from "../src/auth/access.js";
import { signToken } from "../src/auth/tokens.js";
import { hashPassword } from "../src/auth/password.js";
import { config } from "../src/config.js";

const repo = createMemoryRepo();
_setRepo(repo);
await repo.init();

async function makeCompany(slug, name) {
  const c = await repo.createCompany({ name, slug });
  await repo.upsertAssistant(c.id, { key: "general", title: "Общий", keywords: ["цена", "стоит"], qualifyingQuestions: ["Через какой канал удобнее?"] });
  return c;
}

test("company creation + unique slug enforced", async () => {
  const a = await makeCompany("acme", "Acme");
  assert.ok(a.id && a.slug === "acme");
  await assert.rejects(() => repo.createCompany({ name: "Dup", slug: "acme" }));
});

test("company selector lists companies", async () => {
  await makeCompany("beta", "Beta");
  const list = await repo.listCompanies();
  assert.ok(list.length >= 2);
});

test("company isolation: leads do not leak across tenants", async () => {
  const a = await repo.getCompanyBySlug("acme");
  const b = await repo.getCompanyBySlug("beta");
  await repo.saveLead(a.id, { name: "A lead", phone: "+700" });
  await repo.saveLead(b.id, { name: "B lead", phone: "+701" });
  const aLeads = await repo.listLeads(a.id);
  const bLeads = await repo.listLeads(b.id);
  assert.equal(aLeads.length, 1);
  assert.equal(bLeads.length, 1);
  assert.equal(aLeads[0].name, "A lead");
});

test("company-scoped knowledge loads per tenant", async () => {
  const a = await repo.getCompanyBySlug("acme");
  await repo.upsertKnowledge(a.id, { type: "company_base", key: "company_base", content: "Acme делает X" });
  const doc = await repo.getKnowledge(a.id, "company_base");
  assert.match(doc.content, /Acme/);
  const b = await repo.getCompanyBySlug("beta");
  assert.equal(await repo.getKnowledge(b.id, "company_base"), null);
});

test("company settings + write-only secrets", async () => {
  const a = await repo.getCompanyBySlug("acme");
  await saveCompanyConfig(a.id, { "openai.apiKey": "OPENAI_TEST_KEY_SECRET_123", "openai.model": "gpt-4o", "bitrix24.webhookUrl": "https://x/rest/1/abc/" });
  const cfg = await readCompanyConfig(a.id);
  const apiKey = cfg.fields.find((f) => f.key === "openai.apiKey");
  assert.equal(apiKey.value, undefined, "secret value must not be returned");
  assert.equal(apiKey.isSet, true);
  assert.equal(cfg.fields.find((f) => f.key === "openai.model").value, "gpt-4o");
  // Server-side runtime resolves the real secret
  const rt = await resolveCompanyRuntime(a.id);
  assert.equal(rt["openai.apiKey"], "OPENAI_TEST_KEY_SECRET_123");
  const ready = await companyReadiness(a.id);
  assert.equal(ready.openai, true);
  assert.equal(ready.crm, true);
});

test("secrets are isolated between companies", async () => {
  const b = await repo.getCompanyBySlug("beta");
  const rt = await resolveCompanyRuntime(b.id);
  assert.equal(rt["openai.apiKey"], "", "beta must not see acme's secret");
});

test("webhook company resolution by slug (no cross-tenant fallback)", async () => {
  assert.equal((await resolveCompany({ slug: "acme" })).slug, "acme");
  assert.equal(await resolveCompany({ slug: "does-not-exist" }), null);
});

test("per-company dedup: same external id in different companies are both fresh", async () => {
  const a = await repo.getCompanyBySlug("acme");
  const b = await repo.getCompanyBySlug("beta");
  const ca = await repo.upsertConversation(a.id, { channel: "generic", externalUserId: "u1" });
  const cb = await repo.upsertConversation(b.id, { channel: "generic", externalUserId: "u1" });
  const first = await repo.claimInboundMessage(a.id, { conversationId: ca.id, channel: "generic", externalMessageId: "msg-1", text: "hi" });
  const again = await repo.claimInboundMessage(a.id, { conversationId: ca.id, channel: "generic", externalMessageId: "msg-1", text: "hi" });
  const other = await repo.claimInboundMessage(b.id, { conversationId: cb.id, channel: "generic", externalMessageId: "msg-1", text: "hi" });
  assert.equal(first.fresh, true);
  assert.equal(again.fresh, false, "same id same company is a duplicate");
  assert.equal(other.fresh, true, "same id other company is fresh");
});

test("queue enqueue + worker processes inbound (per-company AI + lead)", async () => {
  // beta has no OpenAI key → deterministic demo AI, fully offline.
  const a = await repo.getCompanyBySlug("beta");
  const conv = await repo.upsertConversation(a.id, { channel: "generic", externalUserId: "u2" });
  await repo.enqueueJob({
    companyId: a.id,
    type: "inbound.process",
    payload: { conversationId: conv.id, channel: "generic", externalUserId: "u2", userName: "Bob", externalMessageId: "m-2", text: "Перезвоните мне +7 700 111 22 33" }
  });
  const processed = await drainQueue();
  assert.ok(processed >= 1);
  assert.ok((await repo.queueStats()).completed >= 1);
  const leads = await repo.listLeads(a.id);
  assert.ok(leads.some((l) => l.phone && l.phone.includes("700")), "hot lead created from phone");
  const msgs = await repo.listMessages(a.id, conv.id);
  assert.ok(msgs.some((m) => m.role === "assistant"), "assistant reply stored");
});

test("retry then dead-letter for a persistently failing job", async () => {
  registerHandler("test.boom", async () => {
    throw new Error("boom");
  });
  const a = await repo.getCompanyBySlug("acme");
  await repo.enqueueJob({ companyId: a.id, type: "test.boom", payload: {}, maxAttempts: 3 });
  await drainQueue({ retryBaseMs: 0 });
  assert.ok((await repo.queueStats()).dead_letter >= 1, "moved to dead_letter after max attempts");
});

test("queueHealth: surfaces drain time + recent dead-letter", async () => {
  const h = await repo.queueHealth();
  assert.ok(h.stats && typeof h.stats.completed === "number", "stats present");
  assert.ok(h.lastCompletedAt, "lastCompletedAt set after at least one completed job");
  assert.ok(h.deadLetterCount >= 1, "dead-letter count reflects the boom job");
  assert.ok(Array.isArray(h.deadLetter) && h.deadLetter.some((j) => j.type === "test.boom"), "dead-letter list includes the failing job with lastError");
  assert.ok(h.deadLetter.every((j) => "lastError" in j), "dead-letter rows carry lastError");
});

test("listLeads pagination: limit + offset window newest-first, capped safely", async () => {
  const co = await repo.createCompany({ name: "Page Co", slug: "page-co" });
  for (let i = 1; i <= 5; i++) await repo.saveLead(co.id, { name: `lead ${i}`, phone: `+70${i}` });
  const firstTwo = await repo.listLeads(co.id, 2, 0);
  assert.equal(firstTwo.length, 2);
  assert.equal(firstTwo[0].name, "lead 5", "newest first");
  const nextTwo = await repo.listLeads(co.id, 2, 2);
  assert.equal(nextTwo[0].name, "lead 3", "offset advances the window");
  assert.equal((await repo.listLeads(co.id, 100, 10)).length, 0, "offset past the end is empty, not an error");
});

test("listEvents pagination: offset window works", async () => {
  const co = await repo.createCompany({ name: "Ev Co", slug: "ev-co" });
  for (let i = 1; i <= 4; i++) await repo.saveEvent(co.id, `e${i}`, "info", { i });
  const page = await repo.listEvents(co.id, 2, 1);
  assert.equal(page.length, 2);
  assert.equal(page[0].type, "e3", "newest-first with offset 1 skips e4");
});

test("usage counters incremented by the worker", async () => {
  const a = await repo.getCompanyBySlug("beta");
  const usage = await repo.getUsage(a.id);
  assert.ok(usage && usage.messagesIn >= 1 && usage.messagesOut >= 1);
});

test("compileSystemPrompt uses the company's own knowledge + assistant", () => {
  const assistants = [{ key: "edu", title: "Школы", keywords: ["школа"], qualifyingQuestions: ["Какой возраст?"] }];
  const knowledge = [
    { key: "system_prompt", content: "Ты вежливый менеджер." },
    { key: "company_base", content: "Школа №7, частная." }
  ];
  const prompt = compileSystemPrompt({ company: { name: "School 7" }, knowledge, assistant: matchAssistant(assistants, "нужна школа") });
  assert.match(prompt, /Школа №7/);
  assert.match(prompt, /School 7/);
  assert.match(prompt, /Какой возраст/);
  assert.match(prompt, /JSON/);
});

// ---- Fallback AAA AI sales manager (generateCompanyReply) quality ----
const aaa = { name: "AAA AI" };
const ask = (text, assistants = [{ key: "general", title: "Общий", keywords: [] }]) =>
  generateCompanyReply({ company: aaa, knowledge: [], assistants, text });

test("fallback: greeting explains AAA AI and asks the niche", () => {
  const r = ask("Привет");
  assert.equal(r.contract.intent, "greeting");
  assert.match(r.reply, /AAA AI/);
  assert.match(r.reply, /Telegram|Instagram|WhatsApp/);
  assert.match(r.reply, /\?$/, "ends with a qualifying question");
  assert.equal(r.contract.lead_ready, false);
});

test("fallback: 'что вы делаете' lists services", () => {
  const r = ask("Что вы делаете?");
  assert.equal(r.contract.intent, "what_we_do");
  assert.match(r.reply, /сайт/i);
  assert.match(r.reply, /CRM/);
});

test("fallback: price gives the range and asks to scope", () => {
  const r = ask("Сколько стоит?");
  assert.equal(r.contract.intent, "price");
  assert.match(r.reply, /300 000/);
  assert.match(r.reply, /1 000 000/);
  assert.match(r.reply, /\?$/);
});

test("fallback: school scenario is tailored", () => {
  const r = ask("Нужен бот для школы");
  assert.equal(r.contract.intent, "school");
  assert.match(r.reply, /школ|родител|экскурс/i);
});

test("fallback: website is sold as a sales system", () => {
  const r = ask("Нужен сайт");
  assert.equal(r.contract.intent, "website");
  assert.match(r.reply, /сайт/i);
  assert.match(r.reply, /заявк|CRM|консультант/i);
});

test("fallback: automation asks where leads are lost", () => {
  const r = ask("Нужна автоматизация бизнеса");
  assert.equal(r.contract.intent, "automation");
  assert.match(r.reply, /канал|CRM|тер[яе]/i);
});

test("fallback: 'дорого' answers with value + pilot, not a discount", () => {
  const r = ask("Это дорого");
  assert.equal(r.contract.intent, "price_objection");
  assert.match(r.reply, /пилот/i);
});

test("fallback: 'подумаю' does not push and offers a free breakdown", () => {
  const r = ask("Спасибо, я подумаю");
  assert.equal(r.contract.intent, "thinking");
  assert.match(r.reply, /разбор|пример/i);
  assert.notEqual(r.contract.intent, "price_objection", "distinct from the 'too expensive' objection");
});

test("fallback: CRM question names real systems", () => {
  const r = ask("Можно подключить CRM?");
  assert.equal(r.contract.intent, "crm");
  assert.match(r.reply, /Bitrix24|AmoCRM/);
});

test("fallback: phone -> hot lead, but keeps qualifying (no dead-end)", () => {
  const r = ask("Меня зовут Алексей, телефон +7 701 234 56 78");
  assert.equal(r.contract.lead_ready, true);
  assert.equal(r.contract.handoff_required, true);
  assert.ok(r.contract.lead_score >= 50, "hot lead score stays above CRM thresholds");
  assert.ok(r.contract.lead_data.phone.includes("701"), "phone captured");
  assert.equal(r.contract.lead_data.name, "Алексей", "name captured");
  assert.match(r.reply, /\?$/, "asks a follow-up instead of ending the dialog");
});

test("fallback: explicit booking is a handoff even without a phone yet", () => {
  const r = ask("Хочу заказать AI-менеджера");
  assert.equal(r.contract.intent, "ready_to_buy");
  assert.equal(r.contract.lead_ready, false);
  assert.equal(r.contract.handoff_required, true);
  assert.match(r.reply, /телефон|имя/i);
});

test("compileSystemPrompt: default prompt is a strong sales manager + JSON contract", () => {
  const p = compileSystemPrompt({ company: aaa, knowledge: [], assistant: null });
  assert.match(p, /AI-менеджер/);
  assert.match(p, /JSON/);
  assert.match(p, /квалифиц|потребность|заявк/i);
});

test("inbound enqueues real per-company outbound jobs when configured", async () => {
  const co = await repo.createCompany({ name: "Senders Co", slug: "senders-co" });
  await repo.upsertAssistant(co.id, { key: "general", title: "Общий", keywords: [] });
  // Configure CRM + Telegram + auto-send for THIS company only.
  await saveCompanyConfig(co.id, {
    "bitrix24.webhookUrl": "https://demo.bitrix24.ru/rest/1/abc/",
    "telegram.botToken": "123:ABC",
    "telegram.managerChatId": "999",
    "channels.autoSendReplies": true
  });
  const conv = await repo.upsertConversation(co.id, { channel: "instagram", externalUserId: "ig1" });
  // Run the pipeline directly (avoids queue-claim ordering with leftover jobs).
  await processInbound({
    companyId: co.id,
    payload: { conversationId: conv.id, channel: "instagram", externalUserId: "ig1", userName: "Lena", externalMessageId: "ig-1", text: "Перезвоните мне +7 700 222 33 44" }
  });
  const waiting = await repo.listJobs({ status: "waiting" });
  const types = waiting.filter((j) => j.companyId === co.id).map((j) => j.type).sort();
  assert.deepEqual(types, ["channel.reply", "crm.bitrix24", "telegram.notify"]);
  const leads = await repo.listLeads(co.id);
  assert.ok(leads.some((l) => l.phone && l.phone.includes("700")), "hot lead created");
});

test("demo channel is a sandbox: no external outbound jobs enqueued", async () => {
  const co = await repo.getCompanyBySlug("senders-co");
  const conv = await repo.upsertConversation(co.id, { channel: "demo", externalUserId: "d1" });
  const before = (await repo.listJobs({ status: "waiting" })).filter((j) => j.companyId === co.id).length;
  await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "demo", externalUserId: "d1", text: "Перезвоните +7 700 000 11 22" } });
  const after = (await repo.listJobs({ status: "waiting" })).filter((j) => j.companyId === co.id).length;
  assert.equal(after, before, "demo channel must not enqueue external sends");
});

test("AI Lab dry-run returns a lead preview but persists NOTHING", async () => {
  const co = await repo.createCompany({ name: "Lab Co", slug: "lab-co" });
  await repo.upsertAssistant(co.id, { key: "general", title: "Общий", keywords: [] });
  const leadsBefore = (await repo.listLeads(co.id)).length;
  const jobsBefore = (await repo.listJobs({})).filter((j) => j.companyId === co.id).length;
  const usageBefore = await repo.getUsage(co.id);

  const result = await dryRunInbound({ companyId: co.id, channel: "instagram", text: "Перезвоните +7 700 888 99 00" });
  assert.equal(result.persisted, false);
  assert.equal(result.leadReady, true, "phone => lead ready in preview");
  assert.ok(result.leadPreview && result.leadPreview.phone.includes("700"));
  assert.ok(Array.isArray(result.crmPreview));

  assert.equal((await repo.listLeads(co.id)).length, leadsBefore, "no lead persisted");
  assert.equal((await repo.listJobs({})).filter((j) => j.companyId === co.id).length, jobsBefore, "no job enqueued");
  assert.equal(await repo.getUsage(co.id), usageBefore, "no usage recorded");
});

test("dry-run crmPreview reflects per-company CRM config", async () => {
  const co = await repo.getCompanyBySlug("lab-co");
  await saveCompanyConfig(co.id, { "bitrix24.webhookUrl": "https://x/rest/1/abc/", "bitrix24.minLeadScore": 50 });
  const r = await dryRunInbound({ companyId: co.id, channel: "website", text: "Перезвоните +7 700 111 00 00" });
  const bitrix = r.crmPreview.find((t) => t.type === "bitrix24");
  assert.ok(bitrix && bitrix.configured === true);
  assert.equal(bitrix.willSend, true, "score 80 >= minScore 50");
});

test("pilot readiness: not_ready -> internal_test/pilot_24h as AI context is filled", async () => {
  const co = await repo.createCompany({ name: "Pilot Co", slug: "pilot-co" });
  let pr = await companyPilotReadiness(co.id);
  assert.equal(pr.state, "not_ready", "no AI context yet");
  // Add prompt + base + assistant
  await repo.upsertKnowledge(co.id, { type: "system_prompt", key: "system_prompt", content: "Ты — вежливый AI-менеджер по продажам, выявляй потребность." });
  await repo.upsertKnowledge(co.id, { type: "company_base", key: "company_base", content: "Компания AAA AI делает автоматизацию продаж для бизнеса." });
  await repo.upsertAssistant(co.id, { key: "general", title: "Общий", keywords: [] });
  pr = await companyPilotReadiness(co.id);
  assert.ok(["pilot_24h", "internal_test"].includes(pr.state), `has AI context => ${pr.state}`);
  assert.equal(pr.checks.aiContext.ok, true);
  // Not production in memory mode.
  assert.notEqual(pr.state, "production");
});

test("platformReadiness includes a per-company readiness list (batched, 1 pass)", async () => {
  const R = await platformReadiness({ force: true });
  assert.ok(Array.isArray(R.companies.list) && R.companies.list.length >= 1, "list present");
  const sample = R.companies.list[0];
  assert.ok(sample.id && sample.slug && sample.state, "entry has id/slug/state");
  assert.equal(typeof sample.checks.aiContext, "boolean", "checks are booleans");
  assert.ok(Array.isArray(R.tiers.localPilot), "tiers still present");
});

test("platformReadiness is cached and invalidatable", async () => {
  const a = await platformReadiness({ force: true });
  const b = await platformReadiness();
  assert.equal(a, b, "second call within TTL returns the cached object");
  invalidateReadinessCache();
  const c = await platformReadiness();
  assert.notEqual(c, a, "after invalidate → freshly computed object");
});

test("readinessSnapshot batches all companies (one call) with correct fields", async () => {
  const snap = await repo.readinessSnapshot();
  assert.ok(snap.queue && Array.isArray(snap.companies) && snap.companies.length >= 1);
  const row = snap.companies.find((r) => r.slug === "acme");
  assert.ok(row, "acme present in snapshot");
  assert.equal(typeof row.promptLen, "number");
  assert.equal(typeof row.assistantCount, "number");
  assert.ok(Array.isArray(row.setKeys));
  // acme configured openai.apiKey + bitrix24.webhookUrl earlier -> both in setKeys
  assert.ok(row.setKeys.includes("openai.apiKey") && row.setKeys.includes("bitrix24.webhookUrl"));
});

// ---- Worker runtime/AI-context cache (companyRuntimeCache) ----

test("runtime cache: repeated access of same company hits cache (1 build)", async () => {
  const co = await repo.createCompany({ name: "Cache A", slug: "cache-a" });
  await repo.upsertAssistant(co.id, { key: "general", title: "G", keywords: [] });
  invalidateCompanyCache(co.id);
  const before = _cacheStats().buildCount;
  const b1 = await getCompanyBundle(co.id);
  const b2 = await getCompanyBundle(co.id);
  assert.equal(_cacheStats().buildCount - before, 1, "second access does not rebuild");
  assert.equal(b1, b2, "same cached bundle object");
  assert.ok(b1.compiledPrompt, "bundle exposes compiledPrompt");
});

test("runtime cache: saving settings invalidates -> next access has fresh runtime", async () => {
  const co = await repo.createCompany({ name: "Cache Settings", slug: "cache-settings" });
  await repo.upsertAssistant(co.id, { key: "general", title: "G", keywords: [] });
  await getCompanyBundle(co.id); // warm the cache
  const before = _cacheStats().buildCount;
  await saveCompanyConfig(co.id, { "bitrix24.webhookUrl": "https://x/rest/1/z/" }); // invalidates at source
  const b = await getCompanyBundle(co.id);
  assert.equal(_cacheStats().buildCount - before, 1, "rebuilt after settings save");
  assert.equal(b.runtime["bitrix24.webhookUrl"], "https://x/rest/1/z/", "fresh runtime reflects the save");
});

test("runtime cache: invalidate on AI context change -> new assistant visible", async () => {
  const co = await repo.createCompany({ name: "Cache Context", slug: "cache-context" });
  await repo.upsertAssistant(co.id, { key: "general", title: "G", keywords: [] });
  await getCompanyBundle(co.id);
  await repo.upsertAssistant(co.id, { key: "vip", title: "VIP", keywords: ["vip"] });
  invalidateCompanyCache(co.id); // what the control-center endpoint calls
  const b = await getCompanyBundle(co.id);
  assert.ok(b.assistants.some((a) => a.key === "vip"), "rebuilt bundle includes the new assistant");
});

test("runtime cache: companies never share runtime/secrets", async () => {
  const a = await repo.createCompany({ name: "Iso A", slug: "iso-a" });
  const b = await repo.createCompany({ name: "Iso B", slug: "iso-b" });
  await saveCompanyConfig(a.id, { "openai.apiKey": "OPENAI_TEST_KEY_A_ONLY" });
  const ba = await getCompanyBundle(a.id);
  const bb = await getCompanyBundle(b.id);
  assert.equal(ba.runtime["openai.apiKey"], "OPENAI_TEST_KEY_A_ONLY");
  assert.equal(bb.runtime["openai.apiKey"], "", "company B does not see A's secret");
});

test("runtime cache: TTL expiry rebuilds", async () => {
  const co = await repo.createCompany({ name: "TTL Co", slug: "ttl-co" });
  _setTtlForTest(20);
  try {
    await getCompanyBundle(co.id);
    const before = _cacheStats().buildCount;
    await new Promise((r) => setTimeout(r, 45));
    await getCompanyBundle(co.id);
    assert.equal(_cacheStats().buildCount - before, 1, "expired entry rebuilt");
  } finally {
    _resetTtlForTest();
  }
});

test("runtime cache: worker reuses cache across messages of the same company", async () => {
  const co = await repo.createCompany({ name: "Worker Cache", slug: "worker-cache" });
  await repo.upsertAssistant(co.id, { key: "general", title: "G", keywords: [] });
  invalidateCompanyCache(co.id);
  const conv = await repo.upsertConversation(co.id, { channel: "demo", externalUserId: "wc1" });
  const before = _cacheStats().buildCount;
  await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "demo", externalUserId: "wc1", text: "привет" } });
  await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "demo", externalUserId: "wc1", text: "сколько стоит" } });
  assert.equal(_cacheStats().buildCount - before, 1, "two messages reuse one cached bundle build");
});


test("telegram payload normalizes to canonical inbound message", () => {
  const [msg] = normalizeIncomingMessages("telegram", {
    update_id: 1001,
    message: {
      message_id: 77,
      date: 1710000000,
      chat: { id: 555111, type: "private" },
      from: { id: 555111, first_name: "Alex", last_name: "Pilot", username: "alexpilot" },
      text: "Привет, сколько стоит AI-менеджер?"
    }
  });
  assert.equal(msg.channel, "telegram");
  assert.equal(msg.userId, "555111");
  assert.equal(msg.userName, "Alex Pilot");
  assert.equal(msg.text, "Привет, сколько стоит AI-менеджер?");
  assert.equal(msg.messageId, "77");
});

test("telegram channel can enqueue auto-reply job", async () => {
  const co = await repo.createCompany({ name: "Telegram Co", slug: "telegram-co" });
  await repo.upsertAssistant(co.id, { key: "general", title: "Общий", keywords: [] });
  await saveCompanyConfig(co.id, {
    "telegram.botToken": "123:ABC",
    "channels.autoSendReplies": true
  });
  const conv = await repo.upsertConversation(co.id, { channel: "telegram", externalUserId: "555111", userName: "Alex" });
  await processInbound({
    companyId: co.id,
    payload: { conversationId: conv.id, channel: "telegram", externalUserId: "555111", userName: "Alex", externalMessageId: "tg-77", text: "Перезвоните +7 700 333 44 55" }
  });
  const waiting = await repo.listJobs({ status: "waiting" });
  const own = waiting.filter((j) => j.companyId === co.id).map((j) => j.type).sort();
  assert.deepEqual(own, ["channel.reply"]);
});

// ---- Multi-tenant SaaS isolation (100 companies) ----

test("multi-tenant: each company resolves its OWN telegram token + webhook URL", async () => {
  const a = await repo.createCompany({ name: "Tg A", slug: "tg-a" });
  const b = await repo.createCompany({ name: "Tg B", slug: "tg-b" });
  await saveCompanyConfig(a.id, { "telegram.botToken": "111:AAA", "telegram.managerChatId": "1001" });
  await saveCompanyConfig(b.id, { "telegram.botToken": "222:BBB", "telegram.managerChatId": "2002" });
  const ra = await resolveCompanyRuntime(a.id);
  const rb = await resolveCompanyRuntime(b.id);
  assert.equal(ra["telegram.botToken"], "111:AAA");
  assert.equal(rb["telegram.botToken"], "222:BBB");
  assert.notEqual(ra["telegram.botToken"], rb["telegram.botToken"], "tokens must not bleed across tenants");
  assert.equal(ra["telegram.managerChatId"], "1001");
  assert.ok(telegramWebhookUrl("tg-a").endsWith("/webhooks/tg-a/telegram"));
  assert.ok(telegramWebhookUrl("tg-b").endsWith("/webhooks/tg-b/telegram"));
});

test("multi-tenant: system prompt + knowledge never mix between companies", async () => {
  const a = await repo.createCompany({ name: "Prompt A", slug: "prompt-a" });
  const b = await repo.createCompany({ name: "Prompt B", slug: "prompt-b" });
  await repo.upsertKnowledge(a.id, { type: "system_prompt", key: "system_prompt", content: "СЕКРЕТНЫЙ-ПРОМТ-КОМПАНИИ-А" });
  await repo.upsertKnowledge(a.id, { type: "company_base", key: "company_base", content: "База только компании А" });
  await repo.upsertAssistant(a.id, { key: "general", title: "Общий", keywords: [] });
  await repo.upsertAssistant(b.id, { key: "general", title: "Общий", keywords: [] });
  invalidateCompanyCache(a.id);
  invalidateCompanyCache(b.id);
  const ba = await getCompanyBundle(a.id);
  const bb = await getCompanyBundle(b.id);
  const pa = ba.compiledPrompt(ba.assistants[0]);
  const pb = bb.compiledPrompt(bb.assistants[0]);
  assert.match(pa, /СЕКРЕТНЫЙ-ПРОМТ-КОМПАНИИ-А/);
  assert.doesNotMatch(pb, /СЕКРЕТНЫЙ-ПРОМТ-КОМПАНИИ-А/, "company B prompt must not contain A's prompt");
  assert.equal(await repo.getKnowledge(b.id, "company_base"), null, "B has no knowledge from A");
});

test("multi-tenant: company A cannot read company B leads/events", async () => {
  const a = await repo.createCompany({ name: "Leads A", slug: "leads-a" });
  const b = await repo.createCompany({ name: "Leads B", slug: "leads-b" });
  await repo.saveLead(a.id, { name: "Только A", phone: "+700000001" });
  await repo.saveEvent(b.id, "lead.created", "info", { leadId: "b-only" });
  const aLeads = await repo.listLeads(a.id);
  const bLeads = await repo.listLeads(b.id);
  assert.equal(aLeads.length, 1);
  assert.equal(bLeads.length, 0, "B has no leads from A");
  const bEvents = await repo.listEvents(b.id);
  const aEvents = await repo.listEvents(a.id);
  assert.ok(bEvents.some((e) => e.type === "lead.created"));
  assert.ok(!aEvents.some((e) => e.payload?.leadId === "b-only"), "A must not see B's event");
});

test("multi-tenant: every enqueued job carries a companyId", async () => {
  const a = await repo.createCompany({ name: "Job Co", slug: "job-co" });
  const conv = await repo.upsertConversation(a.id, { channel: "telegram", externalUserId: "u-job" });
  await repo.enqueueJob({ companyId: a.id, type: "inbound.process", payload: { conversationId: conv.id, channel: "telegram", externalUserId: "u-job", text: "привет" } });
  const jobs = await repo.listJobs({ limit: 1000 });
  assert.ok(jobs.length >= 1);
  assert.ok(jobs.every((j) => j.companyId), "no queue job without a companyId");
  assert.ok(jobs.some((j) => j.companyId === a.id && j.type === "inbound.process"));
});

test("cleanup:loadtest only matches lt-NNNN, never default/real companies", () => {
  assert.equal(isLoadTestSlug("lt-0001"), true);
  assert.equal(isLoadTestSlug("lt-42"), true);
  assert.equal(isLoadTestSlug("default"), false, "default is protected");
  assert.equal(isLoadTestSlug("acme"), false, "real company is protected");
  assert.equal(isLoadTestSlug("lt-real-client"), false, "non-numeric lt- is not a load-test slug");
  assert.equal(isLoadTestSlug("school-7"), false);
});

test("deleteCompany removes a load-test company + its data, leaves others intact", async () => {
  const keep = await repo.createCompany({ name: "Real Co", slug: "real-keep" });
  const lt = await repo.createCompany({ name: "LoadTest 9", slug: "lt-0009" });
  await repo.saveLead(lt.id, { name: "tmp", phone: "+700" });
  await repo.saveLead(keep.id, { name: "keep", phone: "+701" });
  assert.equal(isLoadTestSlug(lt.slug), true);
  assert.equal(isLoadTestSlug(keep.slug), false);
  const ok = await repo.deleteCompany(lt.id);
  assert.equal(ok, true);
  assert.equal(await repo.getCompanyBySlug("lt-0009"), null, "lt company gone");
  assert.equal((await repo.listLeads(lt.id)).length, 0, "its leads gone");
  assert.ok(await repo.getCompanyBySlug("real-keep"), "real company kept");
  assert.equal((await repo.listLeads(keep.id)).length, 1, "real company data intact");
});

// ---- Instagram Native (Meta) outbound + settings ----

async function withMockFetch(impl, fn) {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return impl(url, opts); };
  try { await fn(calls); } finally { globalThis.fetch = orig; }
}
const okResponse = (json = {}) => ({ ok: true, status: 200, async text() { return JSON.stringify(json); }, async json() { return json; } });

test("instagram outbound: meta mode calls Graph API with correct payload + Bearer", async () => {
  await withMockFetch(() => okResponse({ message_id: "m1" }), async (calls) => {
    const runtime = { "instagram.mode": "meta", "instagram.pageAccessToken": "PAGE-TOKEN", "instagram.pageId": "PAGE123" };
    const r = await sendChannelReply(runtime, { channel: "instagram", externalUserId: "IGSID-1", text: "Привет от AI" });
    assert.equal(r.sent, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /graph\.facebook\.com\/v[\d.]+\/PAGE123\/messages/);
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.recipient.id, "IGSID-1");
    assert.equal(body.message.text, "Привет от AI");
    assert.equal(body.messaging_type, "RESPONSE");
    assert.equal(calls[0].opts.headers.authorization, "Bearer PAGE-TOKEN");
  });
});

test("instagram outbound: provider mode still posts to replyUrl (back-compat)", async () => {
  await withMockFetch(() => okResponse({}), async (calls) => {
    const runtime = { "instagram.mode": "provider", "instagram.replyUrl": "https://prov.example/send", "instagram.token": "PTOKEN" };
    const r = await sendChannelReply(runtime, { channel: "instagram", externalUserId: "u1", text: "hi" });
    assert.equal(r.sent, true);
    assert.equal(calls[0].url, "https://prov.example/send");
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(body.recipient_id, "u1");
    assert.equal(calls[0].opts.headers.authorization, "Bearer PTOKEN");
  });
});

test("instagram outbound: meta mode without token is a clean skip (no network)", async () => {
  let called = false;
  await withMockFetch(() => { called = true; return okResponse({}); }, async () => {
    const r = await sendChannelReply({ "instagram.mode": "meta" }, { channel: "instagram", externalUserId: "u1", text: "hi" });
    assert.equal(r.sent, false);
    assert.equal(r.reason, "instagram_meta_not_configured");
  });
  assert.equal(called, false, "must not hit the network when unconfigured");
});

test("instagram settings: secrets never returned by the config API", async () => {
  const co = await repo.createCompany({ name: "IG Co", slug: "ig-co" });
  await saveCompanyConfig(co.id, { "instagram.mode": "meta", "instagram.pageId": "PAGE1", "instagram.pageAccessToken": "SECRET-TOKEN", "instagram.verifyToken": "VSECRET", "metaAppSecret": "APPSECRET" });
  const cfg = await readCompanyConfig(co.id);
  const byKey = Object.fromEntries(cfg.fields.map((f) => [f.key, f]));
  assert.equal(byKey["instagram.pageAccessToken"].value, undefined, "page token not returned");
  assert.equal(byKey["instagram.pageAccessToken"].isSet, true);
  assert.equal(byKey["instagram.verifyToken"].value, undefined);
  assert.equal(byKey["metaAppSecret"].value, undefined);
  assert.equal(byKey["instagram.pageId"].value, "PAGE1", "non-secret value returned");
  assert.equal(byKey["instagram.mode"].value, "meta");
  const rt = await resolveCompanyRuntime(co.id);
  assert.equal(rt["instagram.pageAccessToken"], "SECRET-TOKEN", "runtime resolves the real secret server-side");
  assert.equal(rt["instagram.mode"], "meta");
});

test("multi-tenant: platformReadiness handles 100+ companies fast (batched)", async () => {
  for (let i = 0; i < 100; i++) {
    const c = await repo.createCompany({ name: `Perf ${i}`, slug: `perf-${i}` });
    await repo.upsertAssistant(c.id, { key: "general", title: "Общий", keywords: [] });
  }
  invalidateReadinessCache();
  const t = Date.now();
  const R = await platformReadiness({ force: true });
  const ms = Date.now() - t;
  assert.ok(R.companies.list.length >= 100, "all companies present in one batched snapshot");
  assert.ok(ms < 2000, `readiness for 100 companies should be fast (was ${ms}ms)`);
});


// ---- Production auth Phase A (token_version, DB-checked resolveUser, roles) ----

test("auth: resolveUser checks DB — active, token_version, role from DB (not token)", async () => {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret";
  const u = await repo.createUser({ email: "op@aaa.test", passwordHash: hashPassword("password123"), role: "operator" });
  const token = signToken({ sub: u.id, email: u.email, role: "operator", tv: 0 });
  const req = { headers: { authorization: "Bearer " + token } };
  let who = await resolveUser(req, repo);
  assert.ok(who && who.id === u.id);
  await repo.setUserRole(u.id, "admin");
  who = await resolveUser(req, repo);
  assert.equal(who.role, "admin", "role comes from DB, not the old token");
  await repo.setUserStatus(u.id, "disabled");
  assert.equal(await resolveUser(req, repo), null, "disabled user rejected");
  await repo.setUserStatus(u.id, "active");
  await repo.bumpTokenVersion(u.id);
  assert.equal(await resolveUser(req, repo), null, "stale token_version rejected");
});

test("auth: setUserPassword invalidates old tokens (token_version++)", async () => {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret";
  const u = await repo.createUser({ email: "pw@aaa.test", passwordHash: hashPassword("oldpassword"), role: "operator" });
  const req = { headers: { authorization: "Bearer " + signToken({ sub: u.id, email: u.email, role: u.role, tv: 0 }) } };
  assert.ok(await resolveUser(req, repo));
  await repo.setUserPassword(u.id, hashPassword("newpassword"));
  assert.equal(await resolveUser(req, repo), null, "password change kills old sessions");
});

test("auth: no token + no secret -> denied; emergency secret -> owner", async () => {
  assert.equal((await authContext({ headers: {} }, repo)).ok, false);
  const orig = config.webhookSecret;
  config.webhookSecret = "break-glass";
  try {
    const ctx = await authContext({ headers: { "x-aaa-secret": "break-glass" } }, repo);
    assert.equal(ctx.ok, true);
    assert.equal(ctx.viaSecret, true);
    assert.equal(ctx.role, "owner");
  } finally { config.webhookSecret = orig; }
});

test("auth: listUsers never leaks password hashes", async () => {
  const list = await repo.listUsers({ limit: 1000 });
  assert.ok(list.length >= 1);
  assert.ok(list.every((u) => !("passwordHash" in u)), "no password hashes in admin list");
  assert.ok(list.every((u) => "email" in u && "role" in u && "status" in u && "lastLoginAt" in u));
});

test("auth: revokeAccess + listAccessForCompany round-trip", async () => {
  const co = await repo.createCompany({ name: "Acc Co", slug: "acc-co" });
  const u = await repo.createUser({ email: "acc@aaa.test", passwordHash: hashPassword("password123"), role: "viewer" });
  await repo.grantAccess(u.id, co.id, "viewer");
  assert.equal((await repo.listAccessForCompany(co.id)).length, 1);
  assert.equal(await repo.revokeAccess(u.id, co.id), true);
  assert.equal((await repo.listAccessForCompany(co.id)).length, 0);
});

// ---- Phase B RBAC (effective per-company role) ----

test("RBAC: effectiveCompanyRole — secret=owner, global admin=all, operator=per-company, none=null", async () => {
  const co = await repo.createCompany({ name: "RBAC Co", slug: "rbac-co" });
  // break-glass secret -> owner everywhere
  assert.equal(await effectiveCompanyRole({ viaSecret: true }, repo, co.id), "owner");
  // global admin/owner -> their role on all companies
  const admin = { user: { id: "global-admin", role: "admin" }, viaSecret: false };
  assert.equal(await effectiveCompanyRole(admin, repo, co.id), "admin");
  assert.equal(isPlatformAdmin(admin), true);
  // operator without access -> null (no access)
  const op = await repo.createUser({ email: "rbacop@aaa.test", passwordHash: "x", role: "operator" });
  const opAuth = { user: { id: op.id, role: "operator" }, viaSecret: false };
  assert.equal(await effectiveCompanyRole(opAuth, repo, co.id), null);
  assert.equal(isPlatformAdmin(opAuth), false);
  // grant viewer -> viewer; upgrade to operator -> operator
  await repo.grantAccess(op.id, co.id, "viewer");
  assert.equal(await effectiveCompanyRole(opAuth, repo, co.id), "viewer");
  await repo.grantAccess(op.id, co.id, "operator");
  assert.equal(await effectiveCompanyRole(opAuth, repo, co.id), "operator");
});

test("RBAC: no auth context -> no company role", async () => {
  const co = await repo.getCompanyBySlug("rbac-co");
  assert.equal(await effectiveCompanyRole({ ok: false }, repo, co.id), null);
  assert.equal(isPlatformAdmin({ ok: false }), false);
});

// ---------------------------------------------------------------------------
// Phase 4: per-company quotas, rate limits, AI budget
// ---------------------------------------------------------------------------
const {
  PLAN_LIMITS,
  normalizePlan,
  getCompanyLimits,
  checkCompanyRate,
  _resetCompanyRateForTest,
  queuePressure,
  companyUsageReport
} = await import("../src/services/companyLimits.js");

test("limits: existing plan names map to canonical plans (no breakage)", () => {
  assert.equal(normalizePlan("start"), "starter");
  assert.equal(normalizePlan("production"), "enterprise");
  assert.equal(normalizePlan("business"), "business");
  assert.equal(normalizePlan(""), "starter");
  assert.equal(normalizePlan("unknown-plan"), "starter");
});

test("limits: enterprise plan is strictly higher than starter", () => {
  for (const k of Object.keys(PLAN_LIMITS.starter)) {
    assert.ok(PLAN_LIMITS.enterprise[k] > PLAN_LIMITS.starter[k], "enterprise beats starter: " + k);
  }
});

test("limits: per-company settings override plan defaults; monthly column respected", async () => {
  const co = await makeCompany("limits-ovr", "Limits Override");
  // company column monthlyMessageLimit (schema default 10000) drives the monthly cap
  const base = getCompanyLimits({ ...co, plan: "start", monthlyMessageLimit: 777 }, {});
  assert.equal(base.monthlyAiMessages, 777);
  assert.equal(base.dailyAiMessages, PLAN_LIMITS.starter.dailyAiMessages);
  // settings override wins over both plan and column
  await saveCompanyConfig(co.id, { "limits.dailyAiMessages": 5, "limits.widgetPerMinute": 2, "limits.maxQueuedJobs": 3 });
  const rt = await resolveCompanyRuntime(co.id);
  const eff = getCompanyLimits({ ...co, monthlyMessageLimit: 777 }, rt);
  assert.equal(eff.dailyAiMessages, 5);
  assert.equal(eff.widgetPerMinute, 2);
  assert.equal(eff.maxQueuedJobs, 3);
  assert.equal(eff.monthlyAiMessages, 777);
});

test("limits: per-minute window isolates companies (A limited, B keeps working)", () => {
  _resetCompanyRateForTest();
  const a = "company-a-rate", b = "company-b-rate";
  assert.equal(checkCompanyRate("inbound", a, 2).allowed, true);
  assert.equal(checkCompanyRate("inbound", a, 2).allowed, true);
  assert.equal(checkCompanyRate("inbound", a, 2).allowed, false, "A over its limit");
  assert.equal(checkCompanyRate("inbound", b, 2).allowed, true, "B is unaffected by A");
  // scopes are independent too
  assert.equal(checkCompanyRate("widget", a, 2).allowed, true);
  _resetCompanyRateForTest();
});

test("limits: queuePressure blocks unlimited enqueue for one company only", async () => {
  const co = await makeCompany("queue-cap", "Queue Cap");
  const other = await makeCompany("queue-free", "Queue Free");
  const limits = { maxQueuedJobs: 2 };
  for (let i = 0; i < 2; i++) await repo.enqueueJob({ companyId: co.id, type: "inbound.process", payload: {} });
  const p = await queuePressure(co.id, limits, repo);
  assert.equal(p.queued, 2);
  assert.equal(p.over, true, "company at its cap is over");
  const pOther = await queuePressure(other.id, limits, repo);
  assert.equal(pOther.over, false, "other company unaffected");
  await drainQueue(); // clean up for later queue tests
});

test("limits: AI budget blocks OpenAI call, falls back deterministically, no junk lead", async () => {
  const co = await makeCompany("ai-budget", "AI Budget");
  // Real-looking OpenAI key + spent daily budget: the guard must trip BEFORE any network call.
  await saveCompanyConfig(co.id, { "openai.apiKey": "OPENAI_TEST_KEY_NOT_REAL", "limits.dailyAiMessages": 1 });
  await repo.incrementDailyUsage(co.id, { aiMessages: 1 }); // budget already spent
  invalidateCompanyCache(co.id);
  const conv = await repo.upsertConversation(co.id, { channel: "generic", externalUserId: "u-budget" });
  const r = await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "generic", externalUserId: "u-budget", text: "Расскажите про услуги" } });
  assert.equal(r.aiMode, "limit_fallback", "OpenAI was NOT called; deterministic fallback used");
  assert.ok(typeof r.reply === "string" && r.reply.length > 0, "client still gets a reply");
  const events = await repo.listEvents(co.id, 50);
  assert.ok(events.some((e) => e.type === "ai.limit_exceeded"), "ai.limit_exceeded event recorded");
  const leads = await repo.listLeads(co.id);
  assert.equal(leads.length, 0, "no junk lead from a fallback smalltalk reply");
});

test("limits: company under budget with OpenAI key still tries OpenAI (falls back offline)", async () => {
  const co = await makeCompany("ai-ok", "AI OK");
  await saveCompanyConfig(co.id, { "openai.apiKey": "OPENAI_TEST_KEY_NOT_REAL" });
  invalidateCompanyCache(co.id);
  const conv = await repo.upsertConversation(co.id, { channel: "generic", externalUserId: "u-ok" });
  const r = await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "generic", externalUserId: "u-ok", text: "Расскажите про услуги" } });
  // Offline the OpenAI call fails -> demo_fallback (NOT limit_fallback): proves the
  // budget guard passed and the normal path ran.
  assert.equal(r.aiMode, "demo_fallback");
});

test("limits: usage counters increment (monthly + daily), report aggregates them", async () => {
  const co = await makeCompany("usage-co", "Usage Co");
  const conv = await repo.upsertConversation(co.id, { channel: "generic", externalUserId: "u-usage" });
  await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "generic", externalUserId: "u-usage", text: "Хочу узнать цену, мой телефон +77011234567" } });
  const monthly = await repo.getUsage(co.id);
  assert.equal(monthly.messagesIn, 1);
  assert.equal(monthly.messagesOut, 1);
  const daily = await repo.getDailyUsage(co.id);
  assert.equal(daily.messagesIn, 1);
  const report = await companyUsageReport(co, await resolveCompanyRuntime(co.id), repo);
  assert.equal(report.plan, "starter");
  assert.ok(report.limits.dailyAiMessages > 0);
  assert.equal(report.overLimit, false);
  assert.ok(report.percentUsed.daily >= 0 && report.percentUsed.monthly >= 0);
  assert.equal(typeof report.queue.queued, "number");
});

test("limits: failed/dead-letter jobs are counted per company", async () => {
  const co = await makeCompany("fail-count", "Fail Count");
  registerHandler("phase4.fail", async () => { throw new Error("boom"); });
  await repo.enqueueJob({ companyId: co.id, type: "phase4.fail", payload: {}, maxAttempts: 1 });
  await drainQueue();
  const usage = await repo.getUsage(co.id);
  assert.ok(usage.failedJobs >= 1, "failed job counted");
  assert.ok(usage.deadLetterJobs >= 1, "dead-letter counted");
});

test("limits: default company keeps working with plan defaults (no regression)", async () => {
  const def = await repo.getCompanyBySlug("default");
  if (!def) return; // seeded only in some suites
  const limits = getCompanyLimits(def, await resolveCompanyRuntime(def.id));
  assert.ok(limits.dailyAiMessages >= PLAN_LIMITS.starter.dailyAiMessages);
  assert.ok(limits.maxQueuedJobs >= PLAN_LIMITS.starter.maxQueuedJobs);
});

test("limits: memoryRepo and postgresRepo expose the same Phase 4 contract", async () => {
  const fs = await import("node:fs");
  const pgSource = await fs.promises.readFile(new URL("../src/repositories/postgresRepo.js", import.meta.url), "utf8");
  for (const method of ["incrementDailyUsage", "getDailyUsage", "countActiveJobs", "incrementUsage", "getUsage"]) {
    assert.equal(typeof repo[method], "function", "memoryRepo has " + method);
    assert.ok(pgSource.includes("async " + method + "("), "postgresRepo defines " + method);
  }
});

// ---------------------------------------------------------------------------
// Phase 5: observability — metrics, error classification, redaction, alerts
// ---------------------------------------------------------------------------
const {
  recordRequest, requestMetrics, recordCompany, companyMetrics,
  recordError, recentErrorList, workerHeartbeat, workerProcessed, workerStatus,
  _resetMetricsForTest, _boundsForTest
} = await import("../src/services/metrics.js");
const { classifyError, ERROR_KINDS } = await import("../src/services/errorClassifier.js");
const { redact } = await import("../src/utils/logger.js");
const { raiseAlert, recentAlerts, evaluateQueueAlerts, _resetAlertsForTest, _setCooldownForTest, ALERT_COOLDOWN_MS } = await import("../src/services/alerts.js");

test("metrics: request metrics count status classes + latency percentiles", () => {
  _resetMetricsForTest();
  recordRequest({ route: "GET /health", status: 200, ms: 10 });
  recordRequest({ route: "GET /health", status: 200, ms: 20 });
  recordRequest({ route: "POST /api/auth/login", status: 401, ms: 50 });
  recordRequest({ route: "POST /api/x", status: 500, ms: 100 });
  recordRequest({ route: "POST /api/y", status: 429, ms: 5, rateLimited: true });
  recordRequest({ route: "POST /api/z", status: 403, ms: 5, csrf: true });
  const m = requestMetrics();
  assert.equal(m.total, 6);
  assert.equal(m.byClass["2xx"], 2);
  assert.equal(m.byClass["4xx"], 3);
  assert.equal(m.byClass["5xx"], 1);
  assert.equal(m.rateLimited, 1);
  assert.equal(m.authFailures, 1);
  assert.equal(m.csrfFailures, 1);
  assert.ok(m.latencyMs.p50 >= 5 && m.latencyMs.p99 <= 100, "percentiles inside observed range");
  assert.ok(m.topRoutes.find((r) => r.route === "GET /health")?.count === 2);
  _resetMetricsForTest();
});

test("metrics: bounded — routes cap to __other__, latency ring fixed, companies evicted", () => {
  _resetMetricsForTest();
  const b = _boundsForTest();
  for (let i = 0; i < b.maxRoutes + 50; i++) recordRequest({ route: `GET /r${i}`, status: 200, ms: 1 });
  for (let i = 0; i < 2000; i++) recordRequest({ route: "GET /hot", status: 200, ms: 1 });
  for (let i = 0; i < b.maxCompanies + 20; i++) recordCompany(`co-${i}`, { inboundAccepted: 1 });
  const after = _boundsForTest();
  assert.ok(after.routes <= b.maxRoutes + 1, "route table capped (+__other__)");
  assert.ok(after.companies <= b.maxCompanies, "company table capped via eviction");
  const m = requestMetrics();
  assert.ok(m.latencyMs.window <= after.latencyRing, "latency ring bounded");
  _resetMetricsForTest();
});

test("metrics: per-company counters + lastError/lastSuccess", () => {
  _resetMetricsForTest();
  recordCompany("co-m", { inboundAccepted: 2, aiSuccess: 1, leadsCreated: 1 });
  recordCompany("co-m", { lastError: "crm_error: boom" });
  recordCompany("co-m", { lastSuccess: true });
  const c = companyMetrics("co-m");
  assert.equal(c.inboundAccepted, 2);
  assert.equal(c.aiSuccess, 1);
  assert.equal(c.leadsCreated, 1);
  assert.ok(c.lastError.includes("crm_error"));
  assert.ok(c.lastErrorAt && c.lastSuccessAt);
  assert.equal(companyMetrics("unknown-co"), null);
  _resetMetricsForTest();
});

test("classifier: maps statuses, scopes and messages to stable kinds", () => {
  assert.equal(classifyError(new Error("x"), { csrf: true }), "csrf_error");
  assert.equal(classifyError({ status: 401 }), "auth_error");
  assert.equal(classifyError({ status: 429 }), "rate_limited");
  assert.equal(classifyError({ statusCode: 422, message: "validation" }), "validation_error");
  assert.equal(classifyError(new Error("ETIMEDOUT while calling api")), "provider_timeout");
  assert.equal(classifyError(new Error("invalid token for page"), { scope: "channel.reply" }), "provider_auth_error");
  assert.equal(classifyError(new Error("boom"), { scope: "openai" }), "openai_error");
  assert.equal(classifyError(new Error("boom"), { scope: "crm.bitrix24" }), "crm_error");
  assert.equal(classifyError(new Error("boom"), { scope: "telegram.notify" }), "channel_error");
  assert.equal(classifyError(new Error("no_handler:foo")), "queue_error");
  assert.equal(classifyError(new Error("weird")), "internal_error");
  for (const k of ["auth_error", "csrf_error", "rate_limited", "openai_error", "internal_error"]) {
    assert.ok(ERROR_KINDS.includes(k));
  }
});

test("redaction: tokens, cookies, passwords and keys never reach log lines", () => {
  const samples = {
    bearer: "Authorization: Bearer abcDEF123.superSecretPayload456.signaturePart789xyz",
    openai: JSON.stringify({ api_key: "OPENAI_TEST_KEY_PROJECT_ABCDEF1234567890" }),
    telegramPrefixed: "bot123456789:AAHhGx-secret-part-here-123456789012",
    telegramRaw: "7712345678:AAE0abcdefghijklmnopqrstuvwxyz12345",
    meta: "token EAABsbCS1234567890abcdefghij expired",
    bitrix: "https://corp.bitrix24.ru/rest/12/a1b2c3d4e5f6g7h8/crm.lead.add.json",
    cookie: "cookie: aaa_session=eyJhbGciOi.eyJzdWIiOiJhZG1pbiJ9.c2lnbmF0dXJlLXBhcnQtaGVyZQ; aaa_csrf=CsrfTokenValue123",
    jsonSecrets: JSON.stringify({ password: "hunter2-secret", api_key: "key-123", csrf_token: "tok-456", webhook_url: "https://hook/secret" })
  };
  const line = redact(samples);
  for (const secret of ["superSecretPayload456", "OPENAI_TEST_KEY_PROJECT_ABCDEF", "AAHhGx-secret", "AAE0abcdefghijklmnop", "EAABsbCS12345", "a1b2c3d4e5f6g7h8", "eyJzdWIiOiJhZG1pbiJ9", "CsrfTokenValue123", "hunter2-secret", "key-123", "tok-456"]) {
    assert.ok(!line.includes(secret), `secret leaked: ${secret.slice(0, 20)}`);
  }
  assert.ok(line.includes("[REDACTED]"));
});

test("alerts: fire once, respect cooldown, record event, visible in recent list", async () => {
  _resetAlertsForTest();
  const co = await makeCompany("alert-co", "Alert Co");
  const fired1 = await raiseAlert("crm_failures", { companyId: co.id, meta: { error: "x" }, repo });
  const fired2 = await raiseAlert("crm_failures", { companyId: co.id, meta: { error: "y" }, repo });
  assert.equal(fired1, true, "first alert fires");
  assert.equal(fired2, false, "cooldown suppresses the duplicate");
  const events = await repo.listEvents(co.id, 20);
  assert.equal(events.filter((e) => e.type === "alert.crm_failures").length, 1, "exactly one event");
  assert.ok(recentAlerts().some((a) => a.rule === "crm_failures" && a.companyId === co.id));
  // Different company is NOT suppressed by co's cooldown
  const co2 = await makeCompany("alert-co2", "Alert Co2");
  assert.equal(await raiseAlert("crm_failures", { companyId: co2.id, repo }), true);
  // After the cooldown window the same pair can fire again
  _setCooldownForTest(`crm_failures:${co.id}`, Date.now() - ALERT_COOLDOWN_MS - 1000);
  assert.equal(await raiseAlert("crm_failures", { companyId: co.id, repo }), true);
  _resetAlertsForTest();
});

test("alerts: dead-letter in the queue raises a critical alert", async () => {
  _resetAlertsForTest();
  const co = await makeCompany("dead-alert", "Dead Alert");
  registerHandler("phase5.fail", async () => { throw new Error("always fails"); });
  await repo.enqueueJob({ companyId: co.id, type: "phase5.fail", payload: {}, maxAttempts: 1 });
  await drainQueue();
  const snap = await evaluateQueueAlerts({ repo });
  assert.ok(snap.stats.dead_letter >= 1, "dead-letter present");
  assert.ok(recentAlerts().some((a) => a.rule === "dead_letter"), "dead_letter alert fired");
  // Second evaluation inside the cooldown does not duplicate it
  const before = recentAlerts().filter((a) => a.rule === "dead_letter").length;
  await evaluateQueueAlerts({ repo });
  assert.equal(recentAlerts().filter((a) => a.rule === "dead_letter").length, before);
  _resetAlertsForTest();
});

test("alerts: AI limit exceeded raises alert from the worker path", async () => {
  _resetAlertsForTest();
  const co = await makeCompany("ai-alert", "AI Alert");
  await saveCompanyConfig(co.id, { "openai.apiKey": "OPENAI_TEST_KEY_NOT_REAL", "limits.dailyAiMessages": 1 });
  await repo.incrementDailyUsage(co.id, { aiMessages: 1 });
  invalidateCompanyCache(co.id);
  const conv = await repo.upsertConversation(co.id, { channel: "generic", externalUserId: "u-al" });
  await processInbound({ companyId: co.id, payload: { conversationId: conv.id, channel: "generic", externalUserId: "u-al", text: "Расскажите про услуги" } });
  assert.ok(recentAlerts().some((a) => a.rule === "ai_limit_exceeded" && a.companyId === co.id));
  const events = await repo.listEvents(co.id, 20);
  assert.ok(events.some((e) => e.type === "alert.ai_limit_exceeded"));
  _resetAlertsForTest();
});

test("worker heartbeat: reflected in workerStatus (active window)", () => {
  workerHeartbeat();
  workerProcessed(true);
  const s = workerStatus();
  assert.equal(s.inProcessActive, true);
  assert.ok(s.lastHeartbeatAt && s.lastProcessedAt);
  assert.ok(s.processed >= 1);
});

// ---------------------------------------------------------------------------
// Phase 6: provider integrations reliability (mocked fetch — no real network)
// ---------------------------------------------------------------------------
const { providerCall, throwIfRetryable, retryableStatus, providerErrorKind } = await import("../src/services/providerHttp.js");
const { sendTelegram, sendBitrix24, callCompanyOpenAi } = await import("../src/services/companySenders.js");
const { sendInstagramTest, verifyInstagramToken } = await import("../src/services/instagramAdmin.js");

const jsonRes = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });

/** Replace global fetch; returns { calls, urls, restore }. */
function mockFetch(handler) {
  const orig = globalThis.fetch;
  const state = { calls: 0, urls: [], headers: [] };
  globalThis.fetch = async (url, opts = {}) => {
    state.calls += 1;
    state.urls.push(String(url));
    state.headers.push(opts.headers || {});
    return handler(String(url), opts, state.calls);
  };
  state.restore = () => { globalThis.fetch = orig; };
  return state;
}

test("providerHttp: retries retryable 5xx then succeeds", async () => {
  const m = mockFetch((url, opts, n) => (n < 3 ? jsonRes(503, { error: { message: "upstream down" } }) : jsonRes(200, { done: true })));
  try {
    const r = await providerCall({ provider: "bitrix24", url: "https://x.test/y", retries: 3, baseDelayMs: 1 });
    assert.equal(r.ok, true);
    assert.equal(r.data.done, true);
    assert.equal(m.calls, 3, "two 503s retried, third succeeded");
  } finally { m.restore(); }
});

test("providerHttp: 401 is terminal — exactly one call, provider_auth_error, no throw", async () => {
  const m = mockFetch(() => jsonRes(401, { description: "Unauthorized" }));
  try {
    const r = await providerCall({ provider: "telegram", url: "https://x.test/y", retries: 3, baseDelayMs: 1 });
    assert.equal(m.calls, 1, "4xx must NOT be retried");
    assert.equal(r.ok, false);
    assert.equal(r.retryable, false);
    assert.equal(r.errorKind, "provider_auth_error");
    assert.ok(r.reason.includes("Unauthorized"));
    assert.equal(throwIfRetryable(r), r, "terminal failure passes through without throwing");
  } finally { m.restore(); }
});

test("providerHttp: timeout/network classified provider_timeout and retryable", async () => {
  const m = mockFetch(() => { const e = new Error("This operation was aborted"); e.name = "AbortError"; throw e; });
  try {
    const r = await providerCall({ provider: "whatsapp", url: "https://x.test/y", retries: 1, baseDelayMs: 1 });
    assert.equal(m.calls, 2, "network errors retried");
    assert.equal(r.ok, false);
    assert.equal(r.retryable, true);
    assert.equal(r.errorKind, "provider_timeout");
    assert.throws(() => throwIfRetryable(r), /network|abort/i, "retryable failure throws for the queue");
  } finally { m.restore(); }
});

test("providerHttp: helpers — retryableStatus + providerErrorKind mapping", () => {
  assert.equal(retryableStatus(429), true);
  assert.equal(retryableStatus(503), true);
  assert.equal(retryableStatus(408), true);
  assert.equal(retryableStatus(401), false);
  assert.equal(retryableStatus(422), false);
  assert.equal(providerErrorKind({ provider: "openai", statusCode: 500 }), "openai_error");
  assert.equal(providerErrorKind({ provider: "bitrix24", statusCode: 500 }), "crm_error");
  assert.equal(providerErrorKind({ provider: "instagram", statusCode: 429 }), "rate_limited");
  assert.equal(providerErrorKind({ provider: "telegram", statusCode: 400 }), "validation_error");
});

test("telegram: not configured -> skipped, NO network call", async () => {
  const m = mockFetch(() => jsonRes(200, { ok: true }));
  try {
    const r = await sendTelegram({}, { leadScore: 90 });
    assert.equal(r.sent, false);
    assert.equal(r.skipped, true);
    assert.equal(r.provider, "telegram");
    assert.equal(r.reason, "telegram_not_configured");
    assert.equal(m.calls, 0, "no fetch when unconfigured");
  } finally { m.restore(); }
});

test("telegram: persistent 429 throws retryable for the queue (rate_limited)", async () => {
  const m = mockFetch(() => jsonRes(429, { description: "Too Many Requests: retry after 5" }));
  try {
    await assert.rejects(
      () => sendTelegram({ "telegram.botToken": "123456789:AAAtesttokenvalue000000000000000", "telegram.managerChatId": "42" }, { leadScore: 90, channel: "demo" }),
      (e) => e.errorKind === "rate_limited" && e.retryable === true
    );
    assert.ok(m.calls >= 2, "429 was retried before giving up to the queue");
  } finally { m.restore(); }
});

test("telegram: HTTP 200 with ok:false is terminal (chat not found), not a retry storm", async () => {
  const m = mockFetch(() => jsonRes(200, { ok: false, description: "Bad Request: chat not found" }));
  try {
    const r = await sendTelegram({ "telegram.botToken": "123456789:AAAtesttoken", "telegram.managerChatId": "42" }, { leadScore: 90, channel: "demo" });
    assert.equal(r.sent, false);
    assert.equal(r.retryable, false);
    assert.ok(r.error.includes("chat not found"), "legacy error field present for alerts");
    assert.equal(m.calls, 1);
  } finally { m.restore(); }
});

test("bitrix24: 401 terminal provider_auth_error, single call; success returns externalId", async () => {
  let mode = 401;
  const m = mockFetch(() => (mode === 401 ? jsonRes(401, { error_description: "Invalid webhook" }) : jsonRes(200, { result: 777 })));
  try {
    const lead = { leadScore: 90, channel: "demo", name: "X" };
    const fail = await sendBitrix24({ "bitrix24.webhookUrl": "https://portal.test/rest/1/abc" }, lead);
    assert.equal(fail.sent, false);
    assert.equal(fail.retryable, false);
    assert.equal(fail.errorKind, "provider_auth_error");
    assert.equal(m.calls, 1, "401 not retried");
    mode = 200;
    const ok = await sendBitrix24({ "bitrix24.webhookUrl": "https://portal.test/rest/1/abc" }, lead);
    assert.equal(ok.sent, true);
    assert.equal(ok.externalId, "777", "Bitrix lead id surfaced as externalId");
  } finally { m.restore(); }
});

test("instagram: token never leaks into results, and lives in the header, not the URL", async () => {
  const TOKEN = "EAABsecretInstagramToken1234567890";
  const m = mockFetch(() => jsonRes(500, { error: { message: "internal graph error" } }));
  try {
    const verify = await verifyInstagramToken({ token: TOKEN, pageId: "12345" });
    assert.equal(verify.ok, false);
    assert.ok(!JSON.stringify(verify).includes(TOKEN), "verify result must not contain the token");
    assert.ok(m.urls.every((u) => !u.includes(TOKEN)), "token must NOT be in the URL query");
    assert.ok(m.headers.some((h) => String(h.authorization || "").includes(TOKEN)), "token travels via Authorization header");
    const send = await sendInstagramTest({ token: TOKEN, pageId: "12345", recipientId: "999" });
    assert.equal(send.sent, false);
    assert.ok(!JSON.stringify(send).includes(TOKEN), "send result must not contain the token");
  } finally { m.restore(); }
});

test("openai: 401 -> provider_auth_error single call; 429 quota -> rate_limited", async () => {
  let status = 401;
  const m = mockFetch(() => jsonRes(status, { error: { message: status === 401 ? "Incorrect API key provided" : "You exceeded your current quota (insufficient_quota)" } }));
  try {
    await assert.rejects(
      () => callCompanyOpenAi({ apiKey: "OPENAI_TEST_KEY_BAD", systemPrompt: "s", text: "hi" }),
      (e) => e.errorKind === "provider_auth_error" && !String(e.message).includes("OPENAI_TEST_KEY_BAD")
    );
    assert.equal(m.calls, 1, "auth errors are not retried");
    status = 429;
    m.calls = 0;
    await assert.rejects(
      () => callCompanyOpenAi({ apiKey: "OPENAI_TEST_KEY_BAD", systemPrompt: "s", text: "hi" }),
      (e) => e.errorKind === "rate_limited"
    );
    assert.ok(m.calls >= 2, "quota/rate errors retried before falling back");
  } finally { m.restore(); }
});

// ---------------------------------------------------------------------------
// Phase 7: data safety — export without secrets, backup status, retention
// ---------------------------------------------------------------------------
const { buildCompanyExport } = await import("../src/services/companyExport.js");
const { backupStatus, isLoadTestCompany, COMPANY_STATUSES, READ_ONLY_STATUSES } = await import("../src/services/dataSafety.js");

test("export: contains client data, NEVER contains secret values; settings show isSet only", async () => {
  const co = await makeCompany("export-co", "Export Co");
  const SECRET = "OPENAI_TEST_KEY_SUPER_SECRET_EXPORT_12345";
  await saveCompanyConfig(co.id, { "openai.apiKey": SECRET, "telegram.managerChatId": "777", "bitrix24.webhookUrl": "https://portal.test/rest/9/topsecretcode" });
  await repo.upsertKnowledge(co.id, { type: "company_base", key: "company_base", title: "База", content: "Мы продаём экспорт-тесты." });
  const conv = await repo.upsertConversation(co.id, { channel: "generic", externalUserId: "u-exp" });
  await repo.addMessage(co.id, { conversationId: conv.id, channel: "generic", direction: "inbound", role: "user", text: "Привет" });
  await repo.saveLead(co.id, { conversationId: conv.id, channel: "generic", name: "Лид Экспортович", phone: "+77010001122", leadScore: 88 });
  await repo.saveEvent(co.id, "test.export", "info", { note: "event for export" });

  const data = await buildCompanyExport(co.id, repo);
  assert.equal(data.company.slug, "export-co");
  assert.equal(data.counts.leads, 1);
  assert.ok(data.counts.knowledge >= 1);
  assert.ok(data.counts.messages >= 1);
  assert.ok(data.leads[0].phone === "+77010001122");
  assert.ok(data.knowledge.some((k) => k.content.includes("экспорт-тесты")));

  const raw = JSON.stringify(data);
  assert.ok(!raw.includes(SECRET), "OpenAI key must not be in the export");
  assert.ok(!raw.includes("topsecretcode"), "Bitrix webhook code must not be in the export");
  assert.ok(!raw.includes("passwordHash") && !raw.includes("password_hash"), "no password hashes");
  const openaiField = data.settings.find((s) => s.key === "openai.apiKey");
  assert.equal(openaiField.isSet, true, "secret field exports only the isSet flag");
  assert.equal("value" in openaiField, false);
  const chatField = data.settings.find((s) => s.key === "telegram.managerChatId");
  assert.equal(chatField.value, "777", "non-secret settings keep their values");
});

test("export: strictly single-tenant — company B data never leaks into A's export", async () => {
  const a = await makeCompany("export-a", "Export A");
  const b = await makeCompany("export-b", "Export B");
  const convB = await repo.upsertConversation(b.id, { channel: "generic", externalUserId: "u-b" });
  await repo.saveLead(b.id, { conversationId: convB.id, channel: "generic", name: "Чужой Лид", phone: "+77775553311", leadScore: 90 });
  await repo.upsertKnowledge(b.id, { type: "company_base", key: "company_base", title: "B", content: "Секретная база компании B" });
  const data = await buildCompanyExport(a.id, repo);
  const raw = JSON.stringify(data);
  assert.equal(data.counts.leads, 0);
  assert.ok(!raw.includes("+77775553311"), "B's lead phone not in A's export");
  assert.ok(!raw.includes("Секретная база компании B"), "B's knowledge not in A's export");
});

test("backup status: missing dir / empty dir -> not fresh; fresh file detected with age", async () => {
  const os = await import("node:os");
  const path = await import("node:path");
  const fs = await import("node:fs/promises");
  const missing = await backupStatus(path.join(os.tmpdir(), `no-such-dir-${Date.now()}`));
  assert.deepEqual({ count: missing.count, fresh: missing.fresh }, { count: 0, fresh: false });

  const dir = path.join(os.tmpdir(), `aaa-backups-test-${Date.now()}`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "not-a-backup.txt"), "x");
  const empty = await backupStatus(dir);
  assert.equal(empty.count, 0, "non-matching files ignored");
  await fs.writeFile(path.join(dir, "aaa-backup-2099-01-01-00-00.sql"), "-- dump");
  const present = await backupStatus(dir);
  assert.equal(present.count, 1);
  assert.equal(present.fresh, true, "just-written backup is fresh");
  assert.ok(present.ageHours !== null && present.ageHours < 1);
  const stale = await backupStatus(dir, { freshMaxHours: 0 });
  assert.equal(stale.fresh, false, "freshness window respected");
  await fs.rm(dir, { recursive: true, force: true });
});

test("lifecycle vocabulary: statuses + load-test detection", () => {
  assert.deepEqual(COMPANY_STATUSES, ["active", "paused", "archived", "soft_deleted"]);
  assert.ok(READ_ONLY_STATUSES.has("archived") && READ_ONLY_STATUSES.has("soft_deleted"));
  assert.equal(isLoadTestCompany("lt-42"), true);
  assert.equal(isLoadTestCompany("lt-999999"), true);
  assert.equal(isLoadTestCompany("default"), false);
  assert.equal(isLoadTestCompany("client-lt-1"), false);
});

// NOTE: prune uses "older than now" with 0-day window — it clears ALL prior
// events/finished jobs, so this test runs LAST in the suite by design.
test("retention: pruneEvents/pruneFinishedJobs remove old rows, keep audit intact", async () => {
  const co = await makeCompany("retention-co", "Retention Co");
  await repo.saveEvent(co.id, "retention.probe", "info", {});
  await repo.saveAudit({ companyId: co.id, action: "retention.audit_probe", entityType: "test", entityId: null, metadata: {} });
  await new Promise((r) => setTimeout(r, 15)); // cutoff is exclusive: same-ms rows survive
  const ev = await repo.pruneEvents({ olderThanDays: 0 });
  assert.ok(ev.removed >= 1, "old events pruned");
  const evAfter = await repo.listEvents(co.id, 10);
  assert.equal(evAfter.length, 0);
  const audit = await repo.listAudit(co.id, 10);
  assert.ok(audit.some((a) => a.action === "retention.audit_probe"), "audit logs are NOT pruned");

  registerHandler("phase7.ok", async () => ({ ok: true }));
  await repo.enqueueJob({ companyId: co.id, type: "phase7.ok", payload: {} });
  await drainQueue();
  await new Promise((r) => setTimeout(r, 15));
  const jobs = await repo.pruneFinishedJobs({ olderThanDays: 0 });
  assert.ok(jobs.removed >= 1, "finished jobs pruned");
  const waiting = await repo.queueStats();
  assert.equal(waiting.completed, 0, "completed jobs removed");
});

test("auth tokens: hashed, single-use, expiring + emailVerified (memory repo)", async () => {
  const repo = createMemoryRepo();
  const u = await repo.createUser({ email: "tok@aaa.test", passwordHash: "x", role: "operator" });
  assert.equal(u.emailVerified, false, "new users start unverified");

  const t = await repo.createAuthToken({ userId: u.id, type: "password_reset", tokenHash: "h1", expiresAt: new Date(Date.now() + 60000) });
  assert.ok(t.id, "token created");
  const c1 = await repo.consumeAuthToken("password_reset", "h1");
  assert.equal(c1.userId, u.id, "valid token consumed");
  assert.equal(await repo.consumeAuthToken("password_reset", "h1"), null, "single-use: second consume fails");

  await repo.createAuthToken({ userId: u.id, type: "verify_email", tokenHash: "h2", expiresAt: new Date(Date.now() - 1000) });
  assert.equal(await repo.consumeAuthToken("verify_email", "h2"), null, "expired token rejected");

  await repo.createAuthToken({ userId: u.id, type: "verify_email", tokenHash: "h3", expiresAt: new Date(Date.now() + 60000) });
  assert.equal(await repo.consumeAuthToken("password_reset", "h3"), null, "type is scoped");

  await repo.setEmailVerified(u.id, true);
  assert.equal((await repo.getUserById(u.id)).emailVerified, true, "email can be marked verified");
});


