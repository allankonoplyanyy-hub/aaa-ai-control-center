/**
 * Retention cleanup (Phase 7). DRY-RUN by default — nothing is deleted unless
 * you pass --yes. Never touches: companies, leads, conversations, messages,
 * settings, secrets, knowledge, assistants, users, AUDIT LOGS (kept longer for
 * compliance). Load-test companies are handled by `npm run cleanup:loadtest`.
 *
 * Usage:
 *   node tools/retention-cleanup.mjs                 # dry-run, default windows
 *   node tools/retention-cleanup.mjs --yes           # actually delete
 *   node tools/retention-cleanup.mjs --events-days 120 --jobs-days 45 --yes
 */
import { initRepo, getRepo } from "../src/repositories/index.js";

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? Number(args[i + 1]) : def;
};
const confirmed = args.includes("--yes");
const eventsDays = flag("events-days", 90);
const jobsDays = flag("jobs-days", 30);

await initRepo();
const repo = getRepo();

console.log(`Retention cleanup ${confirmed ? "(EXECUTING)" : "(dry-run — pass --yes to execute)"}`);
console.log(`  events  older than ${eventsDays} days`);
console.log(`  finished jobs (completed/dead_letter) older than ${jobsDays} days`);
console.log(`  audit logs: KEPT (not pruned by design)`);

if (!confirmed) {
  console.log("\nDry-run: no changes made.");
  process.exit(0);
}

const events = await repo.pruneEvents({ olderThanDays: eventsDays });
const jobs = await repo.pruneFinishedJobs({ olderThanDays: jobsDays });
await repo.saveAudit({ action: "retention.cleanup", entityType: "system", entityId: null, metadata: { eventsRemoved: events.removed, jobsRemoved: jobs.removed, eventsDays, jobsDays } });

console.log(`\nRemoved: ${events.removed} events, ${jobs.removed} finished jobs.`);
process.exit(0);
