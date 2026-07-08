/**
 * Company resolution for inbound traffic. Never falls back to a shared company in
 * production (would mix tenant data). Dev may fall back to the seeded default.
 */
import { config } from "../config.js";
import { getRepo } from "../repositories/index.js";

export const DEFAULT_COMPANY_SLUG = "default";

/** Resolve by explicit slug (route) or x-aaa-company header (slug or id). */
export async function resolveCompany({ slug, header } = {}) {
  const repo = getRepo();
  if (slug) {
    const c = await repo.getCompanyBySlug(slug);
    if (c) return c;
  }
  if (header) {
    const c = (await repo.getCompanyBySlug(header)) || (await repo.getCompanyById(header));
    if (c) return c;
  }
  return null;
}

/** Like resolveCompany, but allows the seeded default company in non-production. */
export async function resolveCompanyOrDevDefault({ slug, header } = {}) {
  const explicit = await resolveCompany({ slug, header });
  if (explicit) return explicit;
  if (config.env !== "production") {
    return getRepo().getCompanyBySlug(DEFAULT_COMPANY_SLUG);
  }
  return null;
}
