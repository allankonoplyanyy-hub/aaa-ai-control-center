/**
 * Shared helpers for the API route modules (v2Routes / authRoutes / legacyRoutes).
 * Pure routing/audit utilities — no domain logic, no secrets.
 */
import crypto from "crypto";
import { getRepo } from "../repositories/index.js";
import { clientIp } from "../utils/security.js";

/** Match `/api/companies/:id/leads`-style patterns. Returns params or null. */
export function matchPath(pathname, pattern) {
  const ps = pathname.split("/").filter(Boolean);
  const qs = pattern.split("/").filter(Boolean);
  if (ps.length !== qs.length) return null;
  const params = {};
  for (let i = 0; i < qs.length; i++) {
    if (qs[i].startsWith(":")) params[qs[i].slice(1)] = decodeURIComponent(ps[i]);
    else if (qs[i] !== ps[i]) return null;
  }
  return params;
}

/** Append an audit-log row for a request. IP is stored as a truncated hash only. */
export async function audit(req, { companyId, actorUserId, action, entityType, entityId, metadata }) {
  await getRepo().saveAudit({
    companyId: companyId || null,
    actorUserId: actorUserId || null,
    action,
    entityType,
    entityId,
    metadata: metadata || {},
    ipHash: crypto.createHash("sha256").update(clientIp(req)).digest("hex").slice(0, 32)
  });
}
