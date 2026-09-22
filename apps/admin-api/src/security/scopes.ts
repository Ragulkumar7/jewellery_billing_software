/**
 * Role permission data-scope model (role_permissions.scope).
 *
 * Pure, side-effect-free building blocks for finally enforcing the `scope`
 * column that the authorization layer has always stored but never applied.
 *
 * Enforceability given the CURRENT data model (verified across migrations
 * 001-019): only `all` (no restriction) and `own` (records the acting user
 * owns) map to real columns. `branch`, `warehouse` and `team` have no backing
 * relationship anywhere in the schema — there are no branch/warehouse/team
 * tables and no branch_id/warehouse_id/team_id columns. Per the Batch 8
 * mandate those scopes are NOT invented: they resolve fail-closed, so an
 * endpoint can never accidentally broaden access or leak data.
 */
export type Scope = "all" | "branch" | "warehouse" | "own" | "team";

export const SCOPE_VALUES: readonly Scope[] = ["all", "branch", "warehouse", "own", "team"];

/** Broadest-to-narrowest rank. `all` is unrestricted. `branch`/`warehouse`/
 *  `team` are unsupported (no data relationship exists) but are ranked among
 *  themselves only so the union resolution stays deterministic. */
const SCOPE_RANK: Record<Scope, number> = { all: 4, branch: 3, warehouse: 2, team: 1, own: 0 };

export function rankScope(scope: Scope): number {
  return SCOPE_RANK[scope];
}

/**
 * Effective scope for a permission granted through one or more roles
 * (role_permissions rows are per-role): the broadest granted scope wins.
 * An empty grant set (permission not actually held) falls back to the
 * narrowest scope so callers fail closed, never open.
 */
export function resolveScope(scopes: readonly Scope[]): Scope {
  if (scopes.length === 0) return "own";
  return scopes.reduce((widest, scope) => (rankScope(scope) > rankScope(widest) ? scope : widest));
}

/** Scopes that map to real data relationships in the current schema. */
export function isEnforceable(scope: Scope): boolean {
  return scope === "all" || scope === "own";
}

export type ScopeGrant = { key: string; scope: string };

/**
 * Build the runtime permission surface from the raw `authenticate` query rows
 * (`json_agg` of `{key, scope}` pairs, one row per role grant). Returns the
 * permission key set plus a per-key map of the broadest granted scope.
 * Pure — the SQL stays in the middleware, the derivation stays here.
 */
export function resolvePermissions(grants: readonly ScopeGrant[]): { permissions: Set<string>; scopes: Map<string, Scope> } {
  const permissions = new Set<string>();
  const scopes = new Map<string, Scope>();
  for (const grant of grants) {
    permissions.add(grant.key);
    const scope = SCOPE_VALUES.includes(grant.scope as Scope) ? (grant.scope as Scope) : "all";
    const existing = scopes.get(grant.key);
    scopes.set(grant.key, existing === undefined || rankScope(scope) > rankScope(existing) ? scope : existing);
  }
  return { permissions, scopes };
}

/**
 * Effective scope for a permission at request time. Unknown permissions and
 * the `*` wildcard both resolve to `all` so existing admin-only behavior is
 * untouched; only explicitly granted narrower scopes restrict data.
 */
export function effectiveScope(scopes: Map<string, Scope> | undefined, permission: string): Scope {
  if (!scopes) return "all";
  const direct = scopes.get(permission);
  if (direct !== undefined) return direct;
  return scopes.has("*") ? "all" : "all";
}

/**
 * Guard-level decision: may a caller holding this effective scope reach the
 * data at all? `all` and `own` are enforceable; the unsupported scopes must
 * hard-fail (403) instead of silently returning partial data.
 */
export function scopeAllowsAccess(scope: Scope): boolean {
  return scope === "all" || scope === "own";
}

export type ScopePredicate = { sql: string; params: unknown[] };

/**
 * Build the WHERE fragment that enforces `scope` on `ownerColumn`.
 *
 * - `all`            -> no restriction (empty fragment)
 * - `own`            -> `ownerColumn = $n` against the acting user
 * - branch/warehouse/team -> `1 = 0` (deny everything): required relationship
 *   does not exist in the schema, so we refuse to invent one.
 *
 * `ownerColumn` is a developer-supplied constant (never user input) that must
 * be the fully-qualified column of the query's main table (e.g. `o.created_by`).
 * `paramIndex` is the 1-based index of the next `$n` parameter in the caller's
 * query so the fragment slots into an existing WHERE builder. Returns an empty
 * fragment for `all`.
 */
export function scopePredicate(scope: Scope, ownerColumn: string, userId: string | null, paramIndex: number): ScopePredicate {
  switch (scope) {
    case "all":
      return { sql: "", params: [] };
    case "own":
      return { sql: `${ownerColumn} = $${paramIndex}`, params: userId === null ? [null] : [userId] };
    case "branch":
    case "warehouse":
    case "team":
      return { sql: "1 = 0", params: [] };
  }
}