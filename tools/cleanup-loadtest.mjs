/**
 * Safely delete load-test companies (slug `lt-0001`, `lt-0002`, …) and ALL their
 * tenant-scoped data. Never touches `default` or real companies.
 *
 *   npm run cleanup:loadtest -- --dry-run   # show what WOULD be deleted
 *   npm run cleanup:loadtest                # actually delete (asks for nothing else;
 *                                           # the slug pattern is the safety guard)
 *
 * Runs against whatever STORAGE_MODE/DATABASE_URL is configured (Postgres in prod).
 * On Postgres, deletion cascades via FK ON DELETE CASCADE.
 */
import { pathToFileURL } from "url";
import { initRepo, getRepo } from "../src/repositories/index.js";

// Only slugs of the exact load-test shape are eligible. `default` and any other
// company never match this and are protected.
const LOADTEST_SLUG = /^lt-\d{1,6}$/;
const PROTECTED = new Set(["default"]);

export function isLoadTestSlug(slug) {
  return typeof slug === "string" && LOADTEST_SLUG.test(slug) && !PROTECTED.has(slug);
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  await initRepo();
  const repo = getRepo();
  const all = await repo.listCompanies();
  const targets = all.filter((c) => isLoadTestSlug(c.slug));

  console.log(`Companies total: ${all.length}`);
  console.log(`Load-test companies matched (lt-NNNN): ${targets.length}`);
  if (targets.length) {
    console.log(targets.slice(0, 20).map((c) => `  - ${c.slug} (${c.name})`).join("\n"));
    if (targets.length > 20) console.log(`  …and ${targets.length - 20} more`);
  }

  if (!targets.length) {
    console.log("Nothing to clean up.");
    return;
  }
  if (dryRun) {
    console.log(`\nDRY RUN — nothing deleted. Re-run without --dry-run to remove ${targets.length} companies.`);
    return;
  }

  let deleted = 0;
  for (const c of targets) {
    if (!isLoadTestSlug(c.slug)) continue; // defence in depth
    if (await repo.deleteCompany(c.id)) deleted += 1;
  }
  console.log(`\n✓ Deleted ${deleted}/${targets.length} load-test companies (and their data). Protected: ${[...PROTECTED].join(", ")}.`);
}

// Only run when executed directly (`node tools/cleanup-loadtest.mjs`), not on import.
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await main();
  process.exit(0);
}
