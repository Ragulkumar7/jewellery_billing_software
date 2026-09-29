import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { wouldStripLastManageHolderOnRoleChange } from "./identity.js";

const identitySource = readFileSync(join(import.meta.dirname, "identity.ts"), "utf-8");

function route(marker: string, endMarker: string): string {
  return identitySource.slice(identitySource.indexOf(marker), identitySource.indexOf(endMarker, identitySource.indexOf(marker)));
}

const deleteUserRoute = route('router.delete("/api/users/:id"', "router.post(\"/api/users/:id/reset-access\"");
const resetAccessRoute = route('router.post("/api/users/:id/reset-access"', 'router.get("/api/roles"');
const updateUserRoute = route('router.put("/api/users/:id"', 'router.delete("/api/users/:id"');
const updateRoleRoute = route('router.put("/api/roles/:id"', 'router.delete("/api/roles/:id"');
const deleteRoleRoute = route('router.delete("/api/roles/:id"', 'router.get("/api/permissions"');

// ---------------------------------------------------------------------------
// Reassignment guard (pure).
// ---------------------------------------------------------------------------

test("B13: role reassignment is refused only when it strands the last manager", () => {
  assert.equal(wouldStripLastManageHolderOnRoleChange({ targetHolds: true, newRoleHolds: false, otherActiveHolders: 0 }), true);
  assert.equal(wouldStripLastManageHolderOnRoleChange({ targetHolds: true, newRoleHolds: true, otherActiveHolders: 0 }), false);
  assert.equal(wouldStripLastManageHolderOnRoleChange({ targetHolds: true, newRoleHolds: false, otherActiveHolders: 1 }), false);
  assert.equal(wouldStripLastManageHolderOnRoleChange({ targetHolds: false, newRoleHolds: false, otherActiveHolders: 0 }), false);
});

// ---------------------------------------------------------------------------
// Delete User archives; it never hard-deletes.
// ---------------------------------------------------------------------------

test("B13: DELETE /api/users/:id archives instead of removing the row", () => {
  assert.match(deleteUserRoute, /update users set status = 'Inactive'/, "delete must archive via the Active/Inactive lifecycle");
  assert.doesNotMatch(deleteUserRoute, /delete from users/, "delete must never remove the users row (foreign keys and audit history depend on it)");
});

test("B13: deleting a user revokes sessions and burns pending reset tokens", () => {
  assert.match(deleteUserRoute, /update sessions set revoked_at = now\(\) where user_id = \$1 and revoked_at is null/, "all live sessions must be revoked");
  assert.match(deleteUserRoute, /update password_reset_tokens set used_at = now\(\) where user_id = \$1 and used_at is null/, "pending reset tokens must not remain usable");
});

test("B13: deleting a user blocks self-deletion and the last active manager", () => {
  assert.match(deleteUserRoute, /req\.params\.id === req\.auth!\.userId/, "an admin must not be able to delete their own account");
  assert.match(deleteUserRoute, /status\(400\)/, "self-deletion is a 400");
  assert.match(deleteUserRoute, /pg_advisory_xact_lock\(hashtext\('opal_line_last_manage_guard'\)\)/, "the guard must hold the same advisory lock as the other manager guards");
  assert.match(deleteUserRoute, /wouldStripLastManageHolder\(/, "the last active manager must be protected");
  assert.match(deleteUserRoute, /status\(409\)/, "stranding the last manager is a 409");
});

test("B13: deleting a user is audited", () => {
  assert.match(deleteUserRoute, /insert into activity_logs/);
  assert.match(deleteUserRoute, /'Deleted user'/);
});

// ---------------------------------------------------------------------------
// Reset Access mints no credential.
// ---------------------------------------------------------------------------

test("B13: reset-access revokes access and mints no temporary password", () => {
    assert.match(resetAccessRoute, /force_password_change = true/, "reset-access must record the force_password_change flag on the user");
  assert.match(resetAccessRoute, /update sessions set revoked_at = now\(\)/, "live sessions must be revoked");
  assert.match(resetAccessRoute, /update password_reset_tokens set used_at = now\(\)/, "pending reset tokens must be burned");
  assert.doesNotMatch(resetAccessRoute, /hashPassword|randomBytes/, "reset must not generate or store a password");
  assert.match(resetAccessRoute, /status\(404\)/, "an unknown user is a 404");
});

// ---------------------------------------------------------------------------
// User edit.
// ---------------------------------------------------------------------------

test("B13: user update cannot carry a password", () => {
  const schema = identitySource.slice(identitySource.indexOf("export const userUpdateSchema"), identitySource.indexOf("export const roleUpdateSchema"));
  assert.doesNotMatch(schema, /password/, "the update schema must not accept a password; rotation is the reset-access flow");
  assert.match(schema, /roleId: z\.string\(\)\.uuid\(\)/, "the update schema must accept a role reassignment");
  assert.match(schema, /accountExpiresAt/, "account expiry must be manageable");
});

test("B13: user update protects the last active manager and self-demotion", () => {
  assert.match(updateUserRoute, /wouldStripLastManageHolderOnRoleChange\(/, "reassignment must run the last-manager guard");
  assert.match(updateUserRoute, /pg_advisory_xact_lock\(hashtext\('opal_line_last_manage_guard'\)\)/);
  assert.match(updateUserRoute, /You cannot change your own role/, "an admin must not be able to demote themselves");
  assert.match(updateUserRoute, /select id from users where id <> \$1 and \(lower\(username\) = lower\(\$2\) or lower\(email\) = lower\(\$3\)\)/, "a username/email collision must be pre-checked");
  assert.match(updateUserRoute, /status\(409\)/, "a collision is a 409");
});

test("B13: user update keeps user_roles in sync with the canonical role", () => {
  assert.match(updateUserRoute, /delete from user_roles where user_id = \$1/, "stale role grants must be cleared");
  assert.match(updateUserRoute, /insert into user_roles \(user_id, role_id\)/);
  assert.match(updateUserRoute, /insert into activity_logs[\s\S]*'Updated user'/, "the edit must be audited with before/after values");
});

// ---------------------------------------------------------------------------
// Role CRUD.
// ---------------------------------------------------------------------------

test("B13: role update protects the last Master Admin and pre-checks name clashes", () => {
  assert.match(updateRoleRoute, /name === "Master Admin" && name !== "Master Admin"/, "renaming a Master Admin must be checked");
  assert.match(updateRoleRoute, /The last Master Admin role is protected/);
  assert.match(updateRoleRoute, /select id from roles where id <> \$1 and lower\(name\) = lower\(\$2\)/, "a duplicate role name must be pre-checked");
  assert.match(updateRoleRoute, /status\(409\)/);
});

test("B13: role delete refuses system roles and assigned roles", () => {
  assert.match(deleteRoleRoute, /is_system/, "system roles must be refused");
  assert.match(deleteRoleRoute, /System roles cannot be deleted/);
  assert.match(deleteRoleRoute, /select count\(\*\)::int total from user_roles where role_id = \$1/, "an assigned role must be refused so the cascade cannot strip members");
  assert.match(deleteRoleRoute, /reassign them before deleting it/);
  assert.match(deleteRoleRoute, /wouldStripLastManagePermission\(/, "the last role holding system.permissions.manage must be protected");
  assert.match(deleteRoleRoute, /delete from roles where id = \$1/, "a permitted custom role is removed");
  assert.match(deleteRoleRoute, /insert into activity_logs[\s\S]*'Deleted role'/);
});

// ---------------------------------------------------------------------------
// Authorization gates for every new surface.
// ---------------------------------------------------------------------------

test("B13: every new identity route is permission-gated", () => {
  assert.match(deleteUserRoute, /requireScope\("system\.users\.disable"\)/, "delete is a lifecycle action; no system.users.delete permission exists");
  assert.match(updateUserRoute, /requireScope\("system\.users\.edit"\)/);
  assert.match(resetAccessRoute, /requireScope\("system\.users\.edit"\)/);
  assert.match(updateRoleRoute, /requireScope\("system\.roles\.edit"\)/);
  assert.match(deleteRoleRoute, /requireScope\("system\.roles\.delete"\)/);
});

test("B13: the users list exposes the role id and lifecycle state the UI needs", () => {
  const usersList = route('router.get("/api/users"', 'router.post("/api/users"');
  assert.match(usersList, /u\.role_id/, "the edit form needs the role id to preselect");
  assert.match(usersList, /u\.force_password_change/);
  assert.match(usersList, /u\.account_expires_at/);
  assert.match(usersList, /coalesce\(\(select r\.name from roles r where r\.id = u\.role_id\), 'Unassigned'\)/, "the role name must derive from the same column as role_id so they cannot disagree");
});
