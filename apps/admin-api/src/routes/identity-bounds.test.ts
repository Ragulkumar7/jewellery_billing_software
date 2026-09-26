import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const identitySource = readFileSync(join(import.meta.dirname, "identity.ts"), "utf-8");

// ---------------------------------------------------------------------------
// Batch 8 § (unbounded list hardening) regressions.
// The identity routes query a live pool, so the established source-regression
// pattern (see accounts-regression.test.ts) locks the bounds contracts in place.
// ---------------------------------------------------------------------------

test("B8 regression: GET /api/users is bounded by a clamped limit", () => {
  const usersRoute = identitySource.slice(identitySource.indexOf('router.get("/api/users"'), identitySource.indexOf('router.post("/api/users"'));
  assert.match(
    usersRoute,
    /Math\.min\(Math\.max\(Number\(req\.query\.limit\) \|\| 200, 1\), 500\)/,
    "the users list must default to 200 and clamp to [1, 500]",
  );
  assert.match(usersRoute, /order by u\.created_at desc limit \$1/, "the users query must be parameterized with a LIMIT");
});

test("B8 regression: GET /api/users/:id/sessions is bounded by a clamped limit", () => {
  const sessionsRoute = identitySource.slice(
    identitySource.indexOf('router.get("/api/users/:id/sessions"'),
    identitySource.indexOf("export { router as identityRouter }"),
  );
  assert.match(
    sessionsRoute,
    /Math\.min\(Math\.max\(Number\(req\.query\.limit\) \|\| 100, 1\), 500\)/,
    "the sessions list must default to 100 and clamp to [1, 500]",
  );
  assert.match(sessionsRoute, /limit \$2/, "the sessions query must be parameterized with the clamped LIMIT");
});

// ---------------------------------------------------------------------------
// Batch 11 § (last-privileged-user guard TOCTOU closure) regressions.
// Both the user-deactivation guard and the role-permissions guard protect the
// same invariant — at least one active holder of system.permissions.manage —
// so both must run inside a transaction that takes the SAME advisory lock.
// Without it, two concurrent requests could both pass their guard check and
// strip/remove the last holder (check-then-act race).
// ---------------------------------------------------------------------------

const GUARD_LOCK = "pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))";

test("B11 regression: deactivate guards the last active manage holder inside a locked transaction", () => {
  const deactivateRoute = identitySource.slice(
    identitySource.indexOf('router.post("/api/users/:id/deactivate"'),
    identitySource.indexOf('router.get("/api/roles"'),
  );
  assert.match(deactivateRoute, /await client\.query\("begin"\)/, "the guard check and the UPDATE must run in one transaction");
  assert.match(deactivateRoute, new RegExp(GUARD_LOCK.replace(/\(/g, "\\(").replace(/\)/g, "\\)")), "the guard must hold the shared last-manage advisory lock");
  assert.match(deactivateRoute, /wouldStripLastManageHolder/, "the last-active-holder guard must be enforced inside the transaction");
  assert.match(deactivateRoute, /await client\.query\("commit"\)/, "the deactivation must commit only after the guarded update");
  assert.match(deactivateRoute, /finally \{ client\.release\(\);/i, "the transaction client must be released on every path");
});

test("B11 regression: role-permissions update takes the same advisory lock inside its transaction", () => {
  const rolePermsRoute = identitySource.slice(
    identitySource.indexOf('router.put("/api/roles/:id/permissions"'),
    identitySource.indexOf('router.get("/api/permissions"'),
  );
  assert.match(rolePermsRoute, /await client\.query\("begin"\)/, "the permission rewrite must run in a transaction");
  assert.match(rolePermsRoute, new RegExp(GUARD_LOCK.replace(/\(/g, "\\(").replace(/\)/g, "\\)")), "the guard must hold the shared last-manage advisory lock");
  assert.match(rolePermsRoute, /wouldStripLastManagePermission/, "the last-role guard must be enforced inside the transaction");
});

test("B11 regression: both last-privileged guards serialize on the same lock key", () => {
  const deactivateRoute = identitySource.slice(
    identitySource.indexOf('router.post("/api/users/:id/deactivate"'),
    identitySource.indexOf('router.get("/api/roles"'),
  );
  const rolePermsRoute = identitySource.slice(
    identitySource.indexOf('router.put("/api/roles/:id/permissions"'),
    identitySource.indexOf('router.get("/api/permissions"'),
  );
  assert.ok(
    deactivateRoute.includes("opal_line_last_manage_guard") && rolePermsRoute.includes("opal_line_last_manage_guard"),
    "deactivation and role-permission edits must contend on the same advisory lock so both guards see consistent holder state",
  );
});