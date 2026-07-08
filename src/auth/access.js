/**
 * RBAC foundation. Roles are ordered; access checks compare against a minimum.
 * New company APIs are currently guarded by the admin secret (isAdminRequest);
 * the next step is JWT/session login that resolves a user + per-company role
 * (interface below: userCanAccessCompany).
 */
import { verifyAdminSecret } from "../utils/security.js";
import { verifyToken, tokenFromRequest } from "./tokens.js";

export const ROLES = ["viewer", "operator", "admin", "owner"];

/**
 * Resolve the authenticated user from a Bearer token OR the HttpOnly session
 * cookie (Phase 3 browser mode) WITH a DB check: the token must be valid AND the
 * user must still exist, be active, and have a matching token_version. The role
 * is read from the DB (not the old token), so role changes / disable / "logout
 * everywhere" take effect immediately. Returns null otherwise.
 */
export async function resolveUser(req, repo) {
  const payload = verifyToken(tokenFromRequest(req));
  if (!payload || !payload.sub) return null;
  const user = await repo.getUserById(payload.sub);
  if (!user || user.status !== "active") return null;
  if ((user.tokenVersion || 0) !== (payload.tv || 0)) return null;
  return { id: user.id, email: user.email, role: user.role || "operator", status: user.status, lastLoginAt: user.lastLoginAt || null };
}

/** Back-compat alias used by GET /api/auth/me. */
export async function currentUser(req, repo) {
  return resolveUser(req, repo);
}

/**
 * Auth context for a request: a DB-checked operator user OR the emergency admin
 * secret (break-glass = owner). `{ ok, user, viaSecret, role }`.
 */
export async function authContext(req, repo) {
  const user = await resolveUser(req, repo);
  if (user) return { ok: true, user, viaSecret: false, role: user.role };
  if (verifyAdminSecret(req)) return { ok: true, user: null, viaSecret: true, role: "owner" };
  return { ok: false, user: null, viaSecret: false, role: null };
}

export function roleAtLeast(role, min) {
  return ROLES.indexOf(role) >= ROLES.indexOf(min);
}

/** Per-company access check (used by Phase B per-company RBAC). */
export async function userCanAccessCompany(repo, userId, companyId, minRole = "viewer") {
  if (!userId || !companyId) return false;
  const access = await repo.getAccess(userId, companyId);
  return Boolean(access) && roleAtLeast(access.role, minRole);
}

/** Platform staff: emergency secret OR a global admin/owner — sees ALL companies. */
export function isPlatformAdmin(auth) {
  return Boolean(auth?.viaSecret) || (Boolean(auth?.user) && roleAtLeast(auth.user.role, "admin"));
}

/**
 * Platform OWNER only — the CEO panel boundary. The emergency admin secret is
 * break-glass = owner (matches authContext). A global `admin` is NOT an owner and
 * must not pass this guard.
 */
export function isOwner(auth) {
  return Boolean(auth?.viaSecret) || (Boolean(auth?.user) && auth.user.role === "owner");
}

/**
 * Effective role for (request, company): the role the user actually has on THIS
 * company. Emergency secret = owner everywhere; global admin/owner = their global
 * role everywhere; otherwise the per-company user_company_access role, or null if
 * the user has no access to that company.
 */
export async function effectiveCompanyRole(auth, repo, companyId) {
  if (auth?.viaSecret) return "owner";
  if (!auth?.user) return null;
  if (roleAtLeast(auth.user.role, "admin")) return auth.user.role;
  const access = await repo.getAccess(auth.user.id, companyId);
  return access ? access.role : null;
}

/**
 * Guard for company/admin APIs. Accepts EITHER a valid (DB-checked) session token
 * OR the admin secret (emergency / automation fallback).
 */
export async function isAdminRequest(req, repo) {
  return (await authContext(req, repo)).ok;
}

/**
 * Platform-admin request guard for legacy/global endpoints: the emergency secret
 * OR a global admin/owner Bearer token. Single implementation shared by the
 * legacy routes (was a private duplicate inside server.js). Never throws.
 */
export async function isPlatformAdminRequest(req, repo) {
  try {
    return isPlatformAdmin(await authContext(req, repo));
  } catch {
    return false;
  }
}
