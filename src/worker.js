/**
 * Standalone worker process. Run separately from the web server in production:
 *   node src/worker.js   (or npm run worker)
 * Scales horizontally — multiple worker processes claim jobs safely via the
 * Postgres queue (FOR UPDATE SKIP LOCKED).
 */
import { config } from "./config.js";
import { logger } from "./utils/logger.js";
import { initRepo } from "./repositories/index.js";
import { startWorkerLoop } from "./worker/runner.js";

await initRepo();
logger.info("worker.started", {
  storageMode: config.storageMode,
  queueMode: config.queueMode,
  concurrency: config.worker.concurrency
});

const stops = [];
for (let i = 0; i < config.worker.concurrency; i++) {
  stops.push(startWorkerLoop({ pollIntervalMs: config.worker.pollIntervalMs }));
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    logger.info("worker.shutdown", { signal: sig });
    stops.forEach((stop) => stop());
    setTimeout(() => process.exit(0), 250);
  });
}
