/**
 * In-process per-company runtime/AI-context cache for the worker hot path.
 *
 * Without it, processing EACH inbound message of the same company re-reads:
 *   getCompanyById + listAssistants + listKnowledge + resolveCompanyRuntime
 *   (~19 setting/secret reads) + recompiles the system prompt.
 * This caches that bundle per companyId for a short TTL so repeated messages of
 * the same company reuse it. Invalidated explicitly when settings / AI context
 * change. NOT eternal — secrets expire with the TTL too.
 *
 * Security: the bundle (incl. decrypted secrets) lives only in process memory,
 * is never logged or returned by any API, and is keyed strictly by companyId so
 * companies cannot see each other's runtime.
 */
import { getRepo } from "../repositories/index.js";
import { resolveCompanyRuntime } from "./companyConfig.js";
import { compileSystemPrompt } from "./companyAi.js";

/** 30–60s window. Short on purpose: a save invalidates immediately; otherwise a
 *  stale entry self-heals within a minute. */
export const COMPANY_CACHE_TTL_MS = 45_000;

let ttlMs = COMPANY_CACHE_TTL_MS;
const cache = new Map(); // companyId -> { bundle, expiresAt }
let buildCount = 0; // observability / test hook only

async function build(companyId) {
  const repo = getRepo();
  const company = await repo.getCompanyById(companyId);
  if (!company) return null;

  const [runtime, knowledge, assistants] = await Promise.all([
    resolveCompanyRuntime(companyId),
    repo.listKnowledge(companyId),
    repo.listAssistants(companyId)
  ]);

  // Compiled prompt depends on the matched assistant; memoize per assistant key
  // (a company has only a handful), so it is not rebuilt for every message.
  const compiledByAssistant = new Map();
  buildCount += 1;

  return {
    company,
    runtime,
    knowledge,
    assistants,
    compiledPrompt(assistant) {
      const key = assistant?.key || "__default__";
      if (!compiledByAssistant.has(key)) {
        compiledByAssistant.set(key, compileSystemPrompt({ company, knowledge, assistant }));
      }
      return compiledByAssistant.get(key);
    }
  };
}

/**
 * Returns the cached company bundle, building (and caching) it on a miss/expiry.
 * Returns null if the company does not exist (and does NOT cache the miss).
 */
export async function getCompanyBundle(companyId) {
  const now = Date.now();
  const hit = cache.get(companyId);
  if (hit && hit.expiresAt > now) return hit.bundle;
  const bundle = await build(companyId);
  if (bundle) cache.set(companyId, { bundle, expiresAt: now + ttlMs });
  return bundle;
}

/** Drop one company's cached bundle (call after its settings/AI context change). */
export function invalidateCompanyCache(companyId) {
  cache.delete(companyId);
}

/** Drop all cached bundles (e.g. on global config reload). */
export function invalidateAllCompanyCache() {
  cache.clear();
}

// ---- test-only hooks (safe: no secrets, no behavior change in prod) ----
export function _cacheStats() {
  return { size: cache.size, buildCount };
}
export function _setTtlForTest(ms) {
  ttlMs = ms;
}
export function _resetTtlForTest() {
  ttlMs = COMPANY_CACHE_TTL_MS;
}
