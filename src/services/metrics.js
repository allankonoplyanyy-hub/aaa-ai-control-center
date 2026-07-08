/**
 * In-process production metrics (Phase 5). No external services, no unbounded
 * memory: fixed-size ring buffers and capped maps, cheap to record on the hot path.
 *
 * Three groups:
 *  - HTTP request metrics (totals, per-route, status classes, latency percentiles);
 *  - per-company runtime counters (inbound/AI/leads/CRM/channel + last success/error);
 *  - worker heartbeat (in-process signal; cross-process staleness comes from the
 *    repo-backed queue timestamps in queueHealth — see /api/admin/health).
 *
 * NOTE for multi-process deployments: web and worker keep their own in-process
 * counters. The health endpoint therefore mixes in repo-backed queue signals,
 * which are shared. Documented in docs/OBSERVABILITY.md.
 */

const LATENCY_RING_SIZE = 1000; // last N request durations for percentiles
const MAX_ROUTES = 200; // per-route table cap; overflow aggregates into "__other__"
const MAX_COMPANIES = 500; // per-company table cap; least-recently-updated evicted
const MAX_RECENT_ERRORS = 50; // recent classified errors ring

const startedAt = new Date().toISOString();

// ---------------------------------------------------------------------------
// HTTP requests
// ---------------------------------------------------------------------------
const http = {
  total: 0,
  byClass: { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 },
  rateLimited: 0,
  authFailures: 0,
  csrfFailures: 0,
  byRoute: new Map(), // route -> { count, ms, s2xx, s4xx, s5xx }
  latencies: new Array(LATENCY_RING_SIZE).fill(-1),
  latIdx: 0
};

export function recordRequest({ route, status, ms, rateLimited = false, csrf = false }) {
  http.total += 1;
  const cls = status >= 500 ? "5xx" : status >= 400 ? "4xx" : status >= 300 ? "3xx" : "2xx";
  http.byClass[cls] += 1;
  if (rateLimited) http.rateLimited += 1;
  if (csrf) http.csrfFailures += 1;
  if (status === 401) http.authFailures += 1;

  const key = http.byRoute.has(route) || http.byRoute.size < MAX_ROUTES ? route : "__other__";
  let row = http.byRoute.get(key);
  if (!row) {
    row = { count: 0, ms: 0, s2xx: 0, s4xx: 0, s5xx: 0 };
    http.byRoute.set(key, row);
  }
  row.count += 1;
  row.ms += ms;
  if (cls === "2xx" || cls === "3xx") row.s2xx += 1;
  else if (cls === "4xx") row.s4xx += 1;
  else row.s5xx += 1;

  http.latencies[http.latIdx] = ms;
  http.latIdx = (http.latIdx + 1) % LATENCY_RING_SIZE;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export function requestMetrics({ topRoutes = 15 } = {}) {
  const observed = http.latencies.filter((v) => v >= 0).sort((a, b) => a - b);
  const routes = [...http.byRoute.entries()]
    .map(([route, r]) => ({ route, count: r.count, avgMs: r.count ? Math.round(r.ms / r.count) : 0, s2xx: r.s2xx, s4xx: r.s4xx, s5xx: r.s5xx }))
    .sort((a, b) => b.count - a.count)
    .slice(0, topRoutes);
  return {
    startedAt,
    total: http.total,
    byClass: { ...http.byClass },
    rateLimited: http.rateLimited,
    authFailures: http.authFailures,
    csrfFailures: http.csrfFailures,
    latencyMs: {
      p50: percentile(observed, 50),
      p90: percentile(observed, 90),
      p99: percentile(observed, 99),
      window: observed.length
    },
    topRoutes: routes
  };
}

// ---------------------------------------------------------------------------
// Per-company runtime counters
// ---------------------------------------------------------------------------
const companies = new Map(); // companyId -> counters

function companyRow(companyId) {
  let row = companies.get(companyId);
  if (!row) {
    if (companies.size >= MAX_COMPANIES) {
      // Evict the least recently updated row to stay bounded.
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of companies) {
        if (v._touched < oldestAt) {
          oldestAt = v._touched;
          oldestKey = k;
        }
      }
      if (oldestKey) companies.delete(oldestKey);
    }
    row = {
      inboundAccepted: 0, inboundSkipped: 0,
      aiSuccess: 0, aiFail: 0, aiLimitExceeded: 0,
      leadsCreated: 0,
      crmSent: 0, crmSkipped: 0, crmFailed: 0,
      channelSent: 0, channelSkipped: 0, channelFailed: 0,
      rateLimited: 0,
      lastSuccessAt: null, lastErrorAt: null, lastError: null,
      _touched: 0
    };
    companies.set(companyId, row);
  }
  return row;
}

/** Increment company counters: recordCompany(id, { aiSuccess: 1, ... }). */
export function recordCompany(companyId, delta = {}) {
  if (!companyId) return;
  const row = companyRow(companyId);
  row._touched = Date.now();
  for (const [k, v] of Object.entries(delta)) {
    if (k === "lastError") {
      row.lastError = String(v).slice(0, 300);
      row.lastErrorAt = new Date().toISOString();
    } else if (k === "lastSuccess" && v) {
      row.lastSuccessAt = new Date().toISOString();
    } else if (typeof row[k] === "number" && typeof v === "number") {
      row[k] += v;
    }
  }
}

export function companyMetrics(companyId) {
  const row = companies.get(companyId);
  if (!row) return null;
  const { _touched, ...rest } = row;
  return { ...rest };
}

// ---------------------------------------------------------------------------
// Recent classified errors (bounded ring, secrets never stored raw)
// ---------------------------------------------------------------------------
const recentErrors = [];

export function recordError({ kind, companyId = null, message = "", scope = "" }) {
  recentErrors.push({ at: new Date().toISOString(), kind, companyId, scope, message: String(message).slice(0, 200) });
  if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
}

export function recentErrorList() {
  return [...recentErrors].reverse();
}

// ---------------------------------------------------------------------------
// Worker heartbeat (in-process)
// ---------------------------------------------------------------------------
const worker = { lastHeartbeatAt: null, lastProcessedAt: null, processed: 0, failed: 0 };

export function workerHeartbeat() {
  worker.lastHeartbeatAt = new Date().toISOString();
}

export function workerProcessed(ok) {
  worker.lastProcessedAt = new Date().toISOString();
  if (ok) worker.processed += 1;
  else worker.failed += 1;
}

export function workerStatus({ staleAfterMs = 30_000 } = {}) {
  const last = worker.lastHeartbeatAt ? Date.parse(worker.lastHeartbeatAt) : 0;
  return {
    ...worker,
    inProcessActive: Boolean(last && Date.now() - last < staleAfterMs)
  };
}

/** Test hook: reset every in-process metric. */
export function _resetMetricsForTest() {
  http.total = 0;
  http.byClass = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0 };
  http.rateLimited = 0;
  http.authFailures = 0;
  http.csrfFailures = 0;
  http.byRoute.clear();
  http.latencies.fill(-1);
  http.latIdx = 0;
  companies.clear();
  recentErrors.length = 0;
  worker.lastHeartbeatAt = null;
  worker.lastProcessedAt = null;
  worker.processed = 0;
  worker.failed = 0;
}

export function _boundsForTest() {
  return { routes: http.byRoute.size, companies: companies.size, errors: recentErrors.length, latencyRing: LATENCY_RING_SIZE, maxRoutes: MAX_ROUTES, maxCompanies: MAX_COMPANIES };
}
