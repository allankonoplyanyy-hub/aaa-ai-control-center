/**
 * Apply the Postgres schema (idempotent). Requires DATABASE_URL and `pg`.
 *   DATABASE_URL=postgres://user:pass@host:5432/db npm run migrate
 */
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required, e.g. postgres://user:pass@localhost:5432/aaa");
  process.exit(1);
}

const sql = await fs.readFile(path.join(dir, "..", "src", "db", "schema.sql"), "utf8");

let pg;
try {
  pg = await import("pg");
} catch {
  console.error("The 'pg' package is not installed. Run: npm install pg");
  process.exit(1);
}

const Pool = pg.default?.Pool || pg.Pool;
const pool = new Pool({ connectionString: url });
try {
  await pool.query(sql);
  console.log("✓ Schema applied (idempotent).");
} catch (e) {
  console.error("Migration failed:", e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
