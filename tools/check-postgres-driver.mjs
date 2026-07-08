/**
 * Validates the Postgres repository driver. Two modes:
 *
 *   OFFLINE (default)  node tools/check-postgres-driver.mjs
 *     Parity check that needs no real database: loads the real `pg` package,
 *     confirms the Postgres driver implements the full memory-repo contract, and
 *     verifies graceful degradation (ping() === false) against a deliberately
 *     UNREACHABLE address. Deterministic even when a real DB is up, because it
 *     never touches DATABASE_URL.
 *
 *   LIVE               node tools/check-postgres-driver.mjs --live
 *     Requires DATABASE_URL. Runs the same contract parity check, then opens a
 *     real connection and treats a successful ping() as PASS. Use this after the
 *     local PostgreSQL is up (see docs/LOCAL_POSTGRES_PRODUCTION.md).
 *
 * Output always reports: mode, expected method count, missing count, whether the
 * DB is available, and a final PASS/FAIL line. Exit code 0 = PASS, 1 = FAIL.
 */
process.env.STORAGE_MODE = "postgres";

import { createMemoryRepo } from "../src/repositories/memoryRepo.js";
import { createPostgresRepo } from "../src/repositories/postgresRepo.js";

const UNREACHABLE = "postgres://nouser:nopass@127.0.0.1:1/none";
const args = new Set(process.argv.slice(2));
const live = args.has("--live") || args.has("--mode=live");
const mode = live ? "live" : "offline";

function fail(message) {
  console.error(`\n✗ FAIL (${mode} mode): ${message}`);
  process.exit(1);
}

console.log(`mode: ${mode}`);

// In live mode we connect to the real DATABASE_URL; in offline mode we always use
// a guaranteed-unreachable address so the result never depends on a live DB.
let url;
if (live) {
  url = process.env.DATABASE_URL;
  if (!url) fail("--live requires DATABASE_URL (e.g. postgres://postgres:AAA@localhost:5432/aaa).");
  console.log(`target: ${redactUrl(url)}`);
} else {
  url = UNREACHABLE;
  console.log("target: unreachable (offline parity — DATABASE_URL is ignored)");
}

// ---- 1) Contract parity: every memory-repo method must exist on the pg driver ----
const mem = createMemoryRepo();
const expected = Object.keys(mem).filter((k) => typeof mem[k] === "function");
const pgRepo = createPostgresRepo(url);
const missing = expected.filter((m) => typeof pgRepo[m] !== "function");

console.log(`driver: ${pgRepo.driver}`);
console.log(`contract methods expected: ${expected.length}`);
console.log(`missing in postgres driver: ${missing.length}`);
if (missing.length) fail(`postgres driver is missing methods: ${missing.join(", ")}`);

// ---- 2) The real `pg` package must be importable ----
let pgLoaded = false;
try {
  const pg = await import("pg");
  pgLoaded = Boolean(pg.default?.Pool || pg.Pool);
} catch (e) {
  fail(`'pg' package not importable (run: npm install pg). ${e.message}`);
}
console.log(`pg package loaded: ${pgLoaded}`);
if (!pgLoaded) fail("'pg' loaded but no Pool export found.");

// ---- 3) ping() — interpretation depends on mode ----
const t = Date.now();
const reachable = await pgRepo.ping();
const ms = Date.now() - t;
console.log(`db available: ${reachable} (ping ${ms}ms)`);

if (live) {
  if (reachable !== true) {
    fail(`database not reachable at DATABASE_URL. Is PostgreSQL running and the URL/password correct?`);
  }
  console.log("\n✓ PASS (live mode): real pg, full contract, live database reachable.");
} else {
  // Offline: graceful degradation means ping() resolves false (never throws).
  if (reachable !== false) {
    fail("expected ping() to be false against an unreachable DB in offline mode.");
  }
  console.log("\n✓ PASS (offline mode): real pg, full contract, graceful offline degradation.");
  console.log("  For a live check: node tools/check-postgres-driver.mjs --live  (needs DATABASE_URL).");
}

process.exit(0);

/** Hide the password when echoing a connection string. */
function redactUrl(u) {
  try {
    const parsed = new URL(u);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return u.replace(/:\/\/([^:]+):[^@]+@/, "://$1:***@");
  }
}
