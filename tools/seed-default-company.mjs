/**
 * Create/refresh the default company from legacy knowledge files.
 *   npm run seed
 * Uses STORAGE_MODE (memory by default; set STORAGE_MODE=postgres + DATABASE_URL
 * to seed a real database).
 */
import { initRepo } from "../src/repositories/index.js";
import { seedDefaultCompany } from "../src/services/seed.js";

await initRepo();
const company = await seedDefaultCompany();
console.log(`✓ Default company ready: slug="${company.slug}" id=${company.id}`);
process.exit(0);
