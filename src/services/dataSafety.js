/**
 * Data-safety helpers (Phase 7): backup presence/freshness for the production
 * check, and the tenant-lifecycle vocabulary shared by API + tools.
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BACKUP_DIR = path.join(PROJECT_ROOT, ".backups");
const BACKUP_RE = /^aaa-backup-.*\.sql$/;

/** Company lifecycle states. Order matters for the UI; do not rename existing ones. */
export const COMPANY_STATUSES = ["active", "paused", "archived", "soft_deleted"];

/** Statuses hidden from the normal companies list. */
export const HIDDEN_STATUSES = new Set(["soft_deleted"]);

/** Read-only statuses: GETs allowed, writes rejected (except the status change itself). */
export const READ_ONLY_STATUSES = new Set(["archived", "soft_deleted"]);

/**
 * Backup presence + freshness. `dir` is injectable for tests.
 * @returns {Promise<{count:number, newestFile:string|null, newestAt:string|null, ageHours:number|null, fresh:boolean}>}
 */
export async function backupStatus(dir = BACKUP_DIR, { freshMaxHours = 7 * 24 } = {}) {
  let files = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => BACKUP_RE.test(f));
  } catch {
    return { count: 0, newestFile: null, newestAt: null, ageHours: null, fresh: false };
  }
  if (!files.length) return { count: 0, newestFile: null, newestAt: null, ageHours: null, fresh: false };

  let newestFile = null;
  let newestMs = 0;
  for (const f of files) {
    try {
      const st = await fs.stat(path.join(dir, f));
      if (st.mtimeMs > newestMs) {
        newestMs = st.mtimeMs;
        newestFile = f;
      }
    } catch {
      /* ignore unreadable file */
    }
  }
  const ageHours = newestMs ? (Date.now() - newestMs) / 3_600_000 : null;
  return {
    count: files.length,
    newestFile,
    newestAt: newestMs ? new Date(newestMs).toISOString() : null,
    ageHours: ageHours === null ? null : Math.round(ageHours * 10) / 10,
    fresh: ageHours !== null && ageHours <= freshMaxHours
  };
}

/** True for disposable load-test tenants (`lt-1` … `lt-999999`). */
export function isLoadTestCompany(slug) {
  return /^lt-\d{1,6}$/.test(String(slug || ""));
}
