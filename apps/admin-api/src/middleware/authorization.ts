import { createHash } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { pool } from "../db/pool.js";
import { effectiveScope, resolvePermissions, type Scope, type ScopeGrant } from "../security/scopes.js";

export type AuthenticatedRequest = Request & {
  auth?: { userId: string | null; sessionId: string; permissions: Set<string>; scopes: Map<string, Scope> };
};

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// Development-only convenience bypass. It is fail-closed by construction:
// it activates ONLY when NODE_ENV is exactly "development" AND
// DEV_AUTH_BYPASS=true. In any other environment (including an unset
// NODE_ENV in production) an unauthenticated request is rejected below.
// Pure so tests can prove the production bypass cannot activate.
export function shouldDevAuthBypass(nodeEnv: string | undefined, bypassFlag: string | undefined): boolean {
  return nodeEnv === "development" && bypassFlag === "true";
}

function devAuthBypassEnabled(): boolean {
  // Read the live process env: an unset NODE_ENV is NOT "development", so the
  // bypass stays off in every environment except an explicitly dev one.
  return shouldDevAuthBypass(process.env.NODE_ENV, process.env.DEV_AUTH_BYPASS);
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const token = req.header("authorization")?.replace(/^Bearer\s+/i, "");
  if (!token && devAuthBypassEnabled()) {
    req.auth = { userId: null, sessionId: "development", permissions: new Set(["*"]), scopes: new Map([["*", "all"]]) };
    return next();
  }
  if (!token || !pool) return res.status(401).json({ success: false, message: "Authentication required" });
  try {
    const { rows } = await pool.query(
      `select s.id session_id, u.id user_id, u.status,
              coalesce(json_agg(json_build_object('key', p.key, 'scope', coalesce(rp.scope, 'all'))) filter (where p.key is not null), '[]') permission_grants
       from sessions s join users u on u.id = s.user_id
       left join user_roles ur on ur.user_id = u.id
       left join role_permissions rp on rp.role_id = ur.role_id
       left join permissions p on p.id = rp.permission_id
       where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now()
         and (u.account_expires_at is null or u.account_expires_at > now())
       group by s.id, u.id, u.status`, [hashToken(token)],
    );
    const session = rows[0];
    if (!session || session.status !== "Active") return res.status(401).json({ success: false, message: "Session is invalid or inactive" });
    await pool.query("update sessions set last_activity_at = now() where id = $1", [session.session_id]);
    const { permissions, scopes } = resolvePermissions(session.permission_grants as ScopeGrant[]);
    req.auth = { userId: session.user_id, sessionId: session.session_id, permissions, scopes };
    next();
  } catch (error) { next(error); }
}

// Enforces permission KEYS server-side on every protected endpoint. The
// per-permission data SCOPES (role_permissions.scope: all/branch/warehouse/
// own/team) are stored by the permission model but are NOT yet enforced by
// these queries — see the Batch 7 report for the documented gap.
export const requirePermission = (permission: string) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (!req.auth?.permissions.has(permission) && !req.auth?.permissions.has("*")) return res.status(403).json({ success: false, message: `Missing permission: ${permission}` });
  next();
};

/**
 * Data-scope enforcement guard: requires the permission AND requires the
 * caller's effective scope for it to be enforceable. `own` additionally
 * requires an owner column (passed by the route) — global resources have no
 * owner column, so an `own` grant on them is rejected rather than silently
 * ignored. branch/warehouse/team have no backing relationship in the schema
 * and fail closed (403) per the enforcement mandate.
 */
export const requireScope = (permission: string, ownerColumn?: string) => (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  const perms = req.auth?.permissions;
  if (!perms || (!perms.has(permission) && !perms.has("*"))) return res.status(403).json({ success: false, message: `Missing permission: ${permission}` });
  const scope = effectiveScope(req.auth?.scopes, permission);
  if (scope === "branch" || scope === "warehouse" || scope === "team") {
    return res.status(403).json({ success: false, message: `Scope "${scope}" is not supported for ${permission}` });
  }
  if (scope === "own" && !ownerColumn) {
    return res.status(403).json({ success: false, message: `Scope "own" is not supported for ${permission}` });
  }
  next();
};

/**
 * Returns the owner-filter SQL fragment (`ownerColumn = $n`) when the caller's
 * effective scope for `permission` is `own`, plus the bound user id already
 * appended to `params`. Returns "" for `all` scope so callers skip the
 * predicate entirely, and a no-match fragment for an unauthenticated system
 * user (null userId on the dev bypass) so nothing ever leaks.
 */
export function scopeFilter(req: AuthenticatedRequest, permission: string, ownerColumn: string, params: unknown[]): string {
  if (effectiveScope(req.auth?.scopes, permission) !== "own") return "";
  params.push(req.auth?.userId ?? null);
  return `${ownerColumn} = $${params.length}`;
}

export { hashToken };
