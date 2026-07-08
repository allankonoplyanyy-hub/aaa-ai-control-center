/**
 * Load simulation: 100 companies in pilot mode (Phase 9 / PART B).
 *
 * Self-contained: boots the REAL server in-process on a test port with the
 * memory driver (or DATABASE_URL if set), creates 100 `lt-*` tenants with
 * knowledge + assistant, fires inbound webhooks over real HTTP, drains the
 * queue through the REAL worker path (demo AI — no OpenAI/Telegram/CRM network
 * calls, zero spend), then verifies isolation, limits, dead-letter, readiness
 * speed and bounded metrics. Prints a PASS/FAIL report and exits 1 on failure.
 *
 * Usage:  npm run load:100            (default: 100 companies × 3 messages)
 *         node tools/load-100-companies.mjs --companies 50 --messages 2
 * Cleanup (postgres persists data): npm run cleanup:loadtest
 */
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : def;
};
const N_COMPANIES = flag("companies", 100);
const N_MESSAGES = flag("messages", 3);
const PORT = flag("port", 4470);

process.env.PORT = String(PORT);
process.env.NODE_ENV = "test"; // no in-process worker loop: we drain deterministically
process.env.DATA_DIR = path.join(os.tmpdir(), `aaa-load100-${Date.now()}`);
process.env.LOG_LEVEL = "silent";
process.env.RATE_LIMIT_ENABLED = "false"; // per-IP off; per-COMPANY limits stay ON
process.env.WEBHOOK_SECRET = "load-100-secret";
delete process.env.OPENAI_API_KEY; // demo AI only — no external calls, no spend

const base = `http://localhost:${PORT}`;
const t0 = performance.now();

await import("../src/server.js");
await new Promise((r) => setTimeout(r, 300));
const { getRepo } = await import("../src/repositories/index.js");
const { drainQueue } = await import("../src/worker/runner.js");
const { platformReadiness } = await import("../src/services/pilotReadiness.js");
const { _boundsForTest } = await import("../src/services/metrics.js");
const repo = getRepo();

const failures = [];
const check = (name, cond, detail = "") => {
  console.log(`  ${cond ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures.push(name);
};
const pct = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0);

console.log(`\nLOAD TEST: ${N_COMPANIES} companies × ${N_MESSAGES} messages (demo AI, no external calls)\n`);

// ---- 1) Create tenants: knowledge + assistant + niche marker ----
const tCreate = performance.now();
const companies = [];
for (let i = 1; i <= N_COMPANIES; i++) {
  const slug = `lt-${i}`;
  let c = await repo.getCompanyBySlug(slug);
  if (!c) c = await repo.createCompany({ name: `Load Co ${i}`, slug, plan: i % 10 === 0 ? "business" : "start" });
  await repo.upsertKnowledge(c.id, { type: "company_base", key: "company_base", title: "База", content: `Компания LoadCo-${i}. Уникальный маркер: MARKER-${slug}. Продаём услуги автоматизации, средний чек ${100 + i}k.` });
  await repo.upsertAssistant(c.id, { key: "general", title: `Ассистент ${i}`, keywords: ["цена", "стоит"], qualifyingQuestions: ["Какой канал вам удобен?"] });
  companies.push(c);
}
console.log(`Создано/обновлено компаний: ${companies.length} за ${Math.round(performance.now() - tCreate)}ms`);

// ---- 2) Inbound webhooks over real HTTP; measure ACK latency ----
const tInbound = performance.now();
const ackLatencies = [];
let accepted = 0;
let skipped = 0;
for (let i = 1; i <= N_COMPANIES; i++) {
  for (let m = 1; m <= N_MESSAGES; m++) {
    const started = performance.now();
    const res = await fetch(`${base}/webhooks/lt-${i}/generic`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user_id: `user-${i}-${m}`, message_id: `msg-${i}-${m}`, message_text: m === N_MESSAGES ? `Сколько стоит? Мой телефон +7701${String(1000000 + i).slice(1)}` : `Вопрос ${m} про MARKER-lt-${i}` })
    });
    ackLatencies.push(performance.now() - started);
    const j = await res.json();
    if (j.accepted) accepted += j.accepted;
    else skipped += 1;
  }
}
const inboundMs = Math.round(performance.now() - tInbound);
ackLatencies.sort((a, b) => a - b);
console.log(`Inbound: ${accepted} принято, ${skipped} пропущено за ${inboundMs}ms (${Math.round((accepted / inboundMs) * 1000)} msg/s ACK)`);

// ---- 3) Drain the queue through the real worker path ----
const tDrain = performance.now();
const processed = await drainQueue({ max: N_COMPANIES * N_MESSAGES + 100 });
const drainMs = Math.round(performance.now() - tDrain);
console.log(`Worker: обработано ${processed} задач за ${drainMs}ms (${Math.round((processed / Math.max(1, drainMs)) * 1000)} msg/s)\n`);

// ---- 4) Checks ----
console.log("Проверки:");
check("все сообщения приняты", accepted === N_COMPANIES * N_MESSAGES, `${accepted}/${N_COMPANIES * N_MESSAGES}`);
check("worker обработал все inbound-задачи", processed >= accepted, `${processed}`);

const qstats = await repo.queueStats();
check("dead-letter = 0", (qstats.dead_letter || 0) === 0, `dead=${qstats.dead_letter || 0}`);
check("очередь пуста после drain", (qstats.waiting || 0) === 0, `waiting=${qstats.waiting || 0}`);

// isolation: sample companies see ONLY their own data
let isolationOk = true;
for (const i of [1, Math.ceil(N_COMPANIES / 2), N_COMPANIES]) {
  const c = companies[i - 1];
  const msgs = await repo.listConversations(c.id, 50, 0);
  const leads = await repo.listLeads(c.id, 50, 0);
  const marker = `MARKER-lt-${i}`;
  const foreign = JSON.stringify({ msgs, leads }).match(/MARKER-lt-(\d+)/g) || [];
  if (!foreign.every((f) => f === marker)) isolationOk = false;
  if (leads.length < 1) isolationOk = false; // phone message must have created a lead
}
check("изоляция: компании видят только свои данные + свой лид", isolationOk);

// limits: per-company rate limit still enforced under load
const limCo = companies[0];
const { saveCompanyConfig } = await import("../src/services/companyConfig.js");
await saveCompanyConfig(limCo.id, { "limits.inboundPerMinute": 1 });
await fetch(`${base}/webhooks/lt-1/generic`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user_id: "rl-1", message_id: "rl-m1", message_text: "raz" }) });
const rl = await (await fetch(`${base}/webhooks/lt-1/generic`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user_id: "rl-2", message_id: "rl-m2", message_text: "dva" }) })).json();
check("per-company rate limit срабатывает под нагрузкой", rl.skipped === "rate_limited");

// readiness speed for 100 companies
const tReady = performance.now();
const R = await platformReadiness({ force: true });
const readyMs = Math.round(performance.now() - tReady);
check("readiness по всем компаниям < 2000ms", readyMs < 2000, `${readyMs}ms, компаний в списке: ${R.companies.list.length}`);

// metrics stay bounded
const b = _boundsForTest();
check("метрики bounded", b.companies <= b.maxCompanies && b.routes <= b.maxRoutes + 1, `companies=${b.companies}, routes=${b.routes}`);

// ---- 5) Report ----
const report = {
  companies: N_COMPANIES,
  messages: accepted,
  ackLatencyMs: { p50: +pct(ackLatencies, 50).toFixed(1), p90: +pct(ackLatencies, 90).toFixed(1), p99: +pct(ackLatencies, 99).toFixed(1) },
  inboundMs,
  drainMs,
  workerThroughputPerSec: Math.round((processed / Math.max(1, drainMs)) * 1000),
  queue: qstats,
  readinessMs: readyMs,
  totalMs: Math.round(performance.now() - t0),
  result: failures.length ? "FAIL" : "PASS"
};
console.log(`\nОтчёт: ${JSON.stringify(report, null, 2)}`);
console.log(failures.length ? `\nLOAD TEST FAILED: ${failures.join("; ")}` : "\nLOAD TEST PASSED");
if (process.env.DATABASE_URL) console.log("\nБД persistent: удалить lt-компании — npm run cleanup:loadtest");

const { httpServer } = await import("../src/server.js");
await new Promise((r) => httpServer.close(r));
process.exit(failures.length ? 1 : 0);
