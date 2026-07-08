/**
 * Webhook load test for N companies. Drives a RUNNING server over HTTP.
 *   1) start the server:  npm start
 *   2) run:               npm run load:test
 *
 * Env (defaults in []):
 *   BASE_URL [http://localhost:4310]  COMPANIES [100]  USERS_PER_COMPANY [10]
 *   MESSAGES_PER_USER [2]  DUP_RATE [0.1]  CONCURRENCY [50]  DRAIN_SECONDS [60]
 *   WEBHOOK_SECRET / ADMIN_SECRET (prod admin auth; dev uses x-aaa-dev-admin)
 *
 * Uses demo/mock AI (no real OpenAI). Reports companies, messages sent, accepted,
 * duplicates, failures, completed jobs, dead-letter, leads created, duration, and
 * approximate throughput. Default targets the local Postgres production port (4310).
 */
const BASE = process.env.BASE_URL || "http://localhost:4310";
const COMPANIES = Number(process.env.COMPANIES || 100);
const USERS = Number(process.env.USERS_PER_COMPANY || 10);
const MSGS = Number(process.env.MESSAGES_PER_USER || 2);
const DUP_RATE = Number(process.env.DUP_RATE || 0.1);
const CONCURRENCY = Number(process.env.CONCURRENCY || 50);
const DRAIN_SECONDS = Number(process.env.DRAIN_SECONDS || 60);
const SECRET = process.env.WEBHOOK_SECRET || process.env.ADMIN_SECRET || "";

const adminHeaders = SECRET ? { "x-aaa-secret": SECRET } : { "x-aaa-dev-admin": "true" };
const slug = (i) => `lt-${String(i).padStart(4, "0")}`;

async function pool(items, worker, concurrency) {
  const results = [];
  let idx = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (idx < items.length) {
        const i = idx++;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

async function ensureCompanies() {
  const list = Array.from({ length: COMPANIES }, (_, i) => i + 1);
  let created = 0;
  let existed = 0;
  await pool(
    list,
    async (i) => {
      const res = await fetch(`${BASE}/api/companies`, {
        method: "POST",
        headers: { "content-type": "application/json", ...adminHeaders },
        body: JSON.stringify({ name: `LoadTest ${i}`, slug: slug(i) })
      });
      if (res.status === 201) created++;
      else if (res.status === 409) existed++;
      else if (res.status === 401) throw new Error("Unauthorized — set WEBHOOK_SECRET/ADMIN_SECRET");
    },
    CONCURRENCY
  );
  return { created, existed };
}

function buildRequests() {
  const reqs = [];
  for (let c = 1; c <= COMPANIES; c++) {
    for (let u = 1; u <= USERS; u++) {
      let lastId = null;
      for (let m = 0; m < MSGS; m++) {
        const dup = lastId && Math.random() < DUP_RATE;
        const messageId = dup ? lastId : `lt-${c}-${u}-${m}-${Math.random().toString(36).slice(2, 8)}`;
        lastId = messageId;
        reqs.push({
          slug: slug(c),
          body: { user_id: `u${c}_${u}`, user_name: `User ${u}`, message_id: messageId, text: m % 2 ? "Сколько стоит?" : "Перезвоните мне +7 700 111 22 33" }
        });
      }
    }
  }
  return reqs;
}

async function queueSnapshot() {
  try {
    const res = await fetch(`${BASE}/api/admin/queue`, { headers: adminHeaders });
    const j = await res.json();
    return j.stats || {};
  } catch {
    return {};
  }
}

async function globalStats() {
  try {
    const res = await fetch(`${BASE}/api/admin/stats`, { headers: adminHeaders });
    if (!res.ok) return {};
    return await res.json();
  } catch {
    return {};
  }
}

(async () => {
  console.log(`Load test → ${BASE}`);
  console.log(`companies=${COMPANIES} users/company=${USERS} msgs/user=${MSGS} dup=${DUP_RATE} concurrency=${CONCURRENCY}\n`);

  const health = await fetch(`${BASE}/health`).then((r) => r.json()).catch(() => null);
  if (!health) {
    console.error("Server not reachable. Start it with: npm start");
    process.exit(1);
  }

  const t0 = Date.now();
  const comp = await ensureCompanies();
  console.log(`Companies: created=${comp.created} existed=${comp.existed} (${Date.now() - t0}ms)\n`);

  const statsBefore = await globalStats();
  const leadsBefore = Number(statsBefore.leads || 0);

  const reqs = buildRequests();
  let accepted = 0, duplicates = 0, failed = 0;
  const times = [];
  const start = Date.now();

  await pool(
    reqs,
    async (r) => {
      const t = Date.now();
      try {
        const res = await fetch(`${BASE}/webhooks/${r.slug}/generic`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(r.body)
        });
        times.push(Date.now() - t);
        const j = await res.json();
        accepted += j.accepted || 0;
        duplicates += j.duplicates || 0;
        if (!res.ok) failed++;
      } catch {
        failed++;
      }
    },
    CONCURRENCY
  );

  const totalMs = Date.now() - start;
  const avg = times.length ? (times.reduce((a, b) => a + b, 0) / times.length).toFixed(1) : 0;
  const p95 = times.length ? times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)] : 0;

  console.log("=== Webhook results ===");
  console.log(`  requests sent:   ${reqs.length}`);
  console.log(`  accepted:        ${accepted}`);
  console.log(`  duplicate skips: ${duplicates}`);
  console.log(`  failed:          ${failed}`);
  console.log(`  avg response:    ${avg}ms   p95: ${p95}ms   wall: ${totalMs}ms`);
  console.log(`  throughput:      ${(reqs.length / (totalMs / 1000)).toFixed(0)} req/s\n`);

  // Watch the queue drain (separate worker process, or the in-process dev worker).
  console.log("=== Queue drain ===");
  let final = await queueSnapshot();
  for (let i = 0; i < DRAIN_SECONDS; i++) {
    final = await queueSnapshot();
    console.log(`  waiting=${final.waiting || 0} active=${final.active || 0} completed=${final.completed || 0} failed=${final.failed || 0} dead_letter=${final.dead_letter || 0}`);
    if ((final.waiting || 0) === 0 && (final.active || 0) === 0) break;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const statsAfter = await globalStats();
  const leadsCreated = Number(statsAfter.leads || 0) - leadsBefore;
  const drained = (final.waiting || 0) === 0 && (final.active || 0) === 0;

  console.log("\n=== Baseline summary ===");
  console.log(`  companies:        ${COMPANIES}`);
  console.log(`  messages sent:    ${reqs.length}`);
  console.log(`  accepted:         ${accepted}`);
  console.log(`  duplicate skips:  ${duplicates}`);
  console.log(`  failed requests:  ${failed}`);
  console.log(`  completed jobs:   ${final.completed || 0}`);
  console.log(`  dead-letter jobs: ${final.dead_letter || 0}`);
  console.log(`  leads created:    ${leadsCreated >= 0 ? leadsCreated : "n/a"}`);
  console.log(`  queue drained:    ${drained ? "yes" : "NO (still backlog)"}`);
  console.log(`  duration:         ${(totalMs / 1000).toFixed(1)}s (webhook send phase)`);
  console.log(`  throughput:       ~${(reqs.length / (totalMs / 1000)).toFixed(0)} req/s (accept)`);

  const ok = failed === 0 && (final.dead_letter || 0) === 0 && drained;
  console.log(`\nBASELINE ${ok ? "PASS" : "CHECK"}: ${ok ? "all accepted, drained, no dead-letter" : "review failures/backlog/dead-letter above"}`);
  process.exit(ok ? 0 : 1);
})();
