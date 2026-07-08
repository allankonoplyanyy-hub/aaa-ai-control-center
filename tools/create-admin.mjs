/**
 * Create (bootstrap) an admin/operator user with a hashed password.
 *
 *   node tools/create-admin.mjs <email> <password> [role]
 *   ADMIN_EMAIL=... ADMIN_PASSWORD=... node tools/create-admin.mjs
 *
 * role: owner | admin | operator | viewer (default: owner)
 * Password is hashed with scrypt and never printed or logged.
 * Runs against the configured STORAGE_MODE/DATABASE_URL (Postgres in production).
 */
import { pathToFileURL } from "url";
import { initRepo, getRepo } from "../src/repositories/index.js";
import { hashPassword } from "../src/auth/password.js";

async function main() {
  const email = (process.argv[2] || process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.argv[3] || process.env.ADMIN_PASSWORD || "";
  const role = (process.argv[4] || process.env.ADMIN_ROLE || "owner").trim();

  if (!email || !password) {
    console.error("Usage: node tools/create-admin.mjs <email> <password> [role]");
    console.error("   or set ADMIN_EMAIL and ADMIN_PASSWORD env vars.");
    process.exit(1);
  }
  if (password.length < 8) {
    console.error("Password must be at least 8 characters.");
    process.exit(1);
  }

  await initRepo();
  const repo = getRepo();
  try {
    const user = await repo.createUser({ email, passwordHash: hashPassword(password), role, status: "active" });
    console.log(`✓ Admin user created: ${user.email} (role=${user.role})`);
  } catch (e) {
    if (e.statusCode === 409) console.error(`User ${email} already exists. (No update performed.)`);
    else throw e;
  }
  process.exit(0);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  await main();
}
