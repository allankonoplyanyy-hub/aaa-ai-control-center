/**
 * Repository factory. Chooses the storage driver from config.storageMode:
 *   - "memory"   -> in-process multi-tenant store (dev/test, no external deps)
 *   - "postgres" -> pg-backed store (production); `pg` is dynamically imported
 *                   so memory mode never needs the dependency installed.
 */
import { config } from "../config.js";
import { createMemoryRepo } from "./memoryRepo.js";

let repo = null;

export async function initRepo() {
  if (repo) return repo;
  if (config.storageMode === "postgres") {
    const { createPostgresRepo } = await import("./postgresRepo.js");
    repo = createPostgresRepo(config.databaseUrl);
  } else {
    repo = createMemoryRepo();
  }
  await repo.init();
  return repo;
}

export function getRepo() {
  if (!repo) throw new Error("Repository not initialized — call initRepo() first");
  return repo;
}

/** Test hook: inject a fresh repo (e.g. createMemoryRepo()). */
export function _setRepo(r) {
  repo = r;
}
