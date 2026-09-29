import { randomBytes, scrypt as nodeScrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Router, type Router as RouterType } from "express";
import { z } from "zod";
import { logger } from "@repo/utils/logger";
import { pool } from "../db/pool.js";
import { loginLimiter } from "../middleware/rate-limit.js";
import { authenticate, hashToken, requireScope, type AuthenticatedRequest } from "../middleware/authorization.js";

const scrypt = promisify(nodeScrypt);
const router: RouterType = Router();
const loginSchema = z.object({ identity: z.string().min(1).max(255), password: z.string().min(1).max(200) });
export const userSchema = z.object({ firstName: z.string().min(1).max(100), lastName: z.string().max(100).default(""), username: z.string().min(3).max(60), email: z.string().email().max(255), password: z.string().min(12).max(200), roleId: z.string().uuid() });
export const roleSchema = z.object({ name: z.string().min(2).max(80), description: z.string().max(500).optional() });
const permissionSchema = z.object({ permissionIds: z.array(z.string().uuid()), scope: z.enum(["all", "branch", "warehouse", "own", "team"]).default("all") });
// Editing a user never carries a password: credential rotation is exclusively
// the reset-access flow, so an edit payload can never overwrite a hash.
export const userUpdateSchema = z.object({ firstName: z.string().min(1).max(100), lastName: z.string().max(100).default(""), username: z.string().min(3).max(60), email: z.string().email().max(255), roleId: z.string().uuid(), accountExpiresAt: z.string().datetime().nullable().optional() });
export const roleUpdateSchema = z.object({ name: z.string().min(2).max(80), description: z.string().max(500).nullable().optional() });

async function hashPassword(password: string) { const salt = randomBytes(16).toString("hex"); const derived = await scrypt(password, salt, 64) as Buffer; return `scrypt:${salt}:${derived.toString("hex")}`; }
async function verifyPassword(password: string, stored: string) { const [, salt, encoded] = stored.split(":"); if (!salt || !encoded) return false; const actual = await scrypt(password, salt, 64) as Buffer; const expected = Buffer.from(encoded, "hex"); return expected.length === actual.length && timingSafeEqual(expected, actual); }
// Fixed well-formed scrypt hash used for constant-time comparisons when the
// identity is unknown: the same scrypt work still runs so response timing does
// not disclose whether an account exists (username enumeration via timing).
const DUMMY_PASSWORD_HASH = `scrypt:${"ab".repeat(16)}:${"00".repeat(64)}`;
export function selectPasswordHash(user: { password_hash: string } | null): string {
  return user ? user.password_hash : DUMMY_PASSWORD_HASH;
}
// F-4: lockout guard — a role that currently holds system.permissions.manage
// must not lose it while no other role holds it, or the system would have no
// way to ever grant it back (permanent lockout).
export function wouldStripLastManagePermission(args: { targetHolds: boolean; otherRolesHold: boolean; newSetIncludes: boolean }): boolean {
  return args.targetHolds && !args.otherRolesHold && !args.newSetIncludes;
}
// B5: deactivation guard — mirror of F-4 for the user lifecycle. Deactivating
// a user may never remove the last ACTIVE holder of system.permissions.manage,
// or the system would be locked out of managing itself permanently.
export function wouldStripLastManageHolder(args: { targetHolds: boolean; otherActiveHolders: number }): boolean {
  return args.targetHolds && args.otherActiveHolders === 0;
}
// Reassignment guard — same invariant as wouldStripLastManageHolder, for the
// role-change path: moving the target onto a role that does not grant
// system.permissions.manage must not leave the system with no active holder.
export function wouldStripLastManageHolderOnRoleChange(args: { targetHolds: boolean; newRoleHolds: boolean; otherActiveHolders: number }): boolean {
  return !args.newRoleHolds && wouldStripLastManageHolder({ targetHolds: args.targetHolds, otherActiveHolders: args.otherActiveHolders });
}
function unavailable(res: any) { return !pool && res.status(503).json({ success: false, message: "DATABASE_URL is not configured" }); }

type BootstrapCandidate = { email?: string | undefined; password?: string | undefined; role?: string | undefined };

// First-deployment bootstrap: creates the initial account only when BOTH the
// credentials come from explicit BOOTSTRAP_* environment variables AND the
// users table is completely empty. Once any user row exists this path is dead,
// so an attacker can never mint an admin account on a live system by guessing
// environment values.
function bootstrapCandidates(): BootstrapCandidate[] {
  return [
    { email: process.env.BOOTSTRAP_ADMIN_EMAIL, password: process.env.BOOTSTRAP_ADMIN_PASSWORD, role: process.env.BOOTSTRAP_ADMIN_ROLE || "Master Admin" },
    { email: process.env.BOOTSTRAP_MASTER_EMAIL, password: process.env.BOOTSTRAP_MASTER_PASSWORD, role: "Master Admin" },
  ].filter((candidate) => candidate.email && candidate.password);
}

async function bootstrapFirstAdmin(identity: string, password: string): Promise<{ rows: any[] } | null> {
  const candidate = bootstrapCandidates().find(
    (c) => c.email!.toLowerCase() === identity.toLowerCase() && c.password === password,
  );
  if (!candidate) return null;
  const client = await pool!.connect();
  try {
    await client.query("begin");
    // Serialize concurrent first-logins so only one account is ever created.
    await client.query("select pg_advisory_xact_lock(hashtext('opal_line_bootstrap_first_admin'))");
    const existing = await client.query("select id from users limit 1");
    if (existing.rowCount) {
      await client.query("commit");
      return null;
    }
    const role = await client.query("select id from roles where name = $1 limit 1", [candidate.role]);
    if (!role.rows[0]) {
      await client.query("rollback");
      return null;
    }
    const isMaster = candidate.role === "Master Admin";
    const created = await client.query(
      "insert into users (name, first_name, username, email, password_hash, role_id) values ($1,$2,$3,$4,$5,$6) returning *",
      [isMaster ? "Master Admin" : "Manager", isMaster ? "Master" : "Manager", isMaster ? "master.admin.control" : "manager", candidate.email, await hashPassword(candidate.password!), role.rows[0].id],
    );
    await client.query("insert into user_roles (user_id, role_id) values ($1,$2)", [created.rows[0].id, role.rows[0].id]);
    await client.query("commit");
    return created;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Login is rate limited per IP (see middleware/rate-limit.ts). Failed attempts
// and successful logins return identical messages so account existence is not
// disclosed; passwords and tokens are never logged.
router.post("/api/auth/login", loginLimiter, async (req, res, next) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Identity and password are required" });
  if (unavailable(res)) return;
  try {
    const { identity, password } = parsed.data;
    const { rows } = await pool!.query("select * from users where lower(email) = lower($1) or lower(username) = lower($1) limit 1", [identity]);
    let user = rows[0];
    if (!user) {
      // Only reachable on a truly empty users table with matching env credentials.
      const bootstrapped = await bootstrapFirstAdmin(identity, password);
      if (bootstrapped) user = bootstrapped.rows[0];
    }
    const passwordOk = await verifyPassword(password, selectPasswordHash(user));
    const expired = user && user.account_expires_at && new Date(user.account_expires_at) <= new Date();
    if (!user || user.status !== "Active" || expired || !passwordOk) {
      logger.warn({ event: "login_failed", ip: req.ip }, "Failed login attempt");
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }
    const rawToken = randomBytes(32).toString("base64url");
    const session = await pool!.query(
      "insert into sessions (user_id, token_hash, device, browser, ip_address, expires_at) values ($1,$2,$3,$4,$5,now() + interval '8 hours') returning id, expires_at",
      [user.id, hashToken(rawToken), req.headers["user-agent"]?.slice(0, 255), req.headers["user-agent"]?.slice(0, 255), req.ip],
    );
    await pool!.query("update users set last_login = now(), updated_at = now() where id = $1", [user.id]);
    await pool!.query(
      "insert into activity_logs (user_id, module, action, status, ip_address, device_info, remarks) values ($1, 'Authentication', 'Login', 'Success', $2, $3, 'Session created')",
      [user.id, req.ip, req.headers["user-agent"]?.slice(0, 255)],
    );
    res.json({ success: true, data: { token: rawToken, sessionId: session.rows[0].id, expiresAt: session.rows[0].expires_at } });
  } catch (error) { next(error); }
});

router.post("/api/auth/logout", authenticate, async (req: AuthenticatedRequest, res, next) => { try { await pool!.query("update sessions set revoked_at = now() where id = $1", [req.auth!.sessionId]); if (req.auth!.userId) await pool!.query("insert into activity_logs (user_id, module, action, status, remarks) values ($1, 'Authentication', 'Logout', 'Success', 'Session revoked by user')", [req.auth!.userId]); res.json({ success: true }); } catch (error) { next(error); } });
router.get("/api/auth/me", authenticate, async (req: AuthenticatedRequest, res, next) => { try { const { rows } = await pool!.query("select u.id, u.first_name, u.last_name, u.name, u.username, u.email, u.status, u.last_login, u.created_at, coalesce((select json_agg(json_build_object('id', r.id, 'name', r.name)) from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.id), '[]') roles from users u where u.id = $1", [req.auth!.userId]); res.json({ success: true, data: { ...rows[0], permissions: [...req.auth!.permissions] } }); } catch (error) { next(error); } });

router.get("/api/users", authenticate, requireScope("system.users.view"), async (req, res, next) => { try { const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500); const { rows } = await pool!.query("select u.id, u.first_name, u.last_name, u.name, u.username, u.email, u.status, u.last_login, u.created_at, u.role_id, u.force_password_change, u.account_expires_at, coalesce((select r.name from roles r where r.id = u.role_id), 'Unassigned') role from users u order by u.created_at desc limit $1", [limit]); res.json({ success: true, data: rows }); } catch (error) { next(error); } });
router.post("/api/users", authenticate, requireScope("system.users.create"), async (req: AuthenticatedRequest, res, next) => { const parsed = userSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid user payload", issues: parsed.error.issues }); try { const user = parsed.data; const role = await pool!.query("select id from roles where id = $1", [user.roleId]); if (!role.rows[0]) return res.status(400).json({ success: false, message: "Role not found" }); const passwordHash = await hashPassword(user.password); const created = await pool!.query("insert into users (name, first_name, last_name, username, email, password_hash, role_id) values ($1,$2,$3,$4,$5,$6,$7) returning id, name, first_name, last_name, username, email, status, created_at", [`${user.firstName} ${user.lastName}`.trim(), user.firstName, user.lastName, user.username, user.email, passwordHash, user.roleId]); await pool!.query("insert into user_roles (user_id, role_id) values ($1,$2)", [created.rows[0].id, user.roleId]); await pool!.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value) values ($1,'System','Created user',$2,'User',$3)", [req.auth!.userId, created.rows[0].id, JSON.stringify({ username: user.username, roleId: user.roleId })]); res.status(201).json({ success: true, data: created.rows[0] }); } catch (error) { next(error); } });
router.post("/api/users/:id/revoke-sessions", authenticate, requireScope("system.users.edit"), async (req: AuthenticatedRequest, res, next) => { try { await pool!.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [req.params.id]); await pool!.query("insert into activity_logs (user_id, module, action, record_id, record_type) values ($1,'System','Revoked sessions',$2,'User')", [req.auth!.userId, req.params.id]); res.json({ success: true }); } catch (error) { next(error); } });
router.post("/api/users/:id/activate", authenticate, requireScope("system.users.disable"), async (req: AuthenticatedRequest, res, next) => { try { const { rows } = await pool!.query("update users set status = 'Active', updated_at = now() where id = $1 returning id, status", [req.params.id]); if (!rows[0]) return res.status(404).json({ success: false, message: "User not found" }); await pool!.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value) values ($1,'System','Activated user',$2,'User',$3)", [req.auth!.userId, req.params.id, JSON.stringify({ status: "Active" })]); res.json({ success: true, data: rows[0] }); } catch (error) { next(error); } });
router.post("/api/users/:id/deactivate", authenticate, requireScope("system.users.disable"), async (req: AuthenticatedRequest, res, next) => { if (req.params.id === req.auth!.userId) return res.status(400).json({ success: false, message: "You cannot deactivate your own account" }); const client = await pool!.connect(); try { await client.query("begin"); await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))"); const manage = await client.query("select p.id from permissions p where p.key = 'system.permissions.manage' limit 1"); const managePermissionId = manage.rows[0]?.id as string | undefined; if (managePermissionId) { const holders = await client.query("select distinct u.id from users u join user_roles ur on ur.user_id = u.id join role_permissions rp on rp.role_id = ur.role_id where rp.permission_id = $1 and u.status = 'Active'", [managePermissionId]); if (wouldStripLastManageHolder({ targetHolds: holders.rows.some((r: any) => r.id === req.params.id), otherActiveHolders: holders.rows.filter((r: any) => r.id !== req.params.id).length })) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "Cannot deactivate the last active user holding system.permissions.manage" }); } } const { rows } = await client.query("update users set status = 'Inactive', updated_at = now() where id = $1 returning id, status", [req.params.id]); if (!rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "User not found" }); } await client.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null", [req.params.id]); await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value) values ($1,'System','Deactivated user',$2,'User',$3)", [req.auth!.userId, req.params.id, JSON.stringify({ status: "Inactive" })]); await client.query("commit"); res.json({ success: true, data: rows[0] }); } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); } });

router.put("/api/users/:id", authenticate, requireScope("system.users.edit"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = userUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid user payload", issues: parsed.error.issues });
  const { firstName, lastName, username, email, roleId, accountExpiresAt = null } = parsed.data;
  const client = await pool!.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))");
    const before = await client.query("select first_name, last_name, username, email, role_id, account_expires_at, status from users where id = $1 for update", [req.params.id]);
    if (!before.rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "User not found" }); }
    if (req.params.id === req.auth!.userId && before.rows[0].role_id !== roleId) { await client.query("rollback").catch(() => undefined); return res.status(400).json({ success: false, message: "You cannot change your own role" }); }
    if (!(await client.query("select id from roles where id = $1", [roleId])).rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(400).json({ success: false, message: "Role not found" }); }
    const clash = await client.query("select id from users where id <> $1 and (lower(username) = lower($2) or lower(email) = lower($3)) limit 1", [req.params.id, username, email]);
    if (clash.rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "Username or email is already in use" }); }
    const manage = await client.query("select p.id from permissions p where p.key = 'system.permissions.manage' limit 1");
    const managePermissionId = manage.rows[0]?.id as string | undefined;
    if (managePermissionId && before.rows[0].role_id !== roleId) {
      const newRoleHolds = (await client.query("select 1 from role_permissions where role_id = $1 and permission_id = $2 limit 1", [roleId, managePermissionId])).rows.length > 0;
      const holders = await client.query("select distinct u.id from users u join user_roles ur on ur.user_id = u.id join role_permissions rp on rp.role_id = ur.role_id where rp.permission_id = $1 and u.status = 'Active'", [managePermissionId]);
      if (wouldStripLastManageHolderOnRoleChange({ targetHolds: holders.rows.some((r: any) => r.id === req.params.id), newRoleHolds, otherActiveHolders: holders.rows.filter((r: any) => r.id !== req.params.id).length })) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "Cannot move the last active user holding system.permissions.manage onto a role that lacks it" }); }
    }
    const { rows } = await client.query("update users set name = $2, first_name = $3, last_name = $4, username = $5, email = $6, role_id = $7, account_expires_at = $8, updated_at = now() where id = $1 returning id, name, first_name, last_name, username, email, status, role_id, force_password_change, account_expires_at, last_login, created_at", [req.params.id, `${firstName} ${lastName}`.trim(), firstName, lastName, username, email, roleId, accountExpiresAt]);
    await client.query("delete from user_roles where user_id = $1", [req.params.id]);
    await client.query("insert into user_roles (user_id, role_id) values ($1,$2)", [req.params.id, roleId]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, previous_value, new_value) values ($1,'System','Updated user',$2,'User',$3,$4)", [req.auth!.userId, req.params.id, JSON.stringify(before.rows[0]), JSON.stringify(rows[0])]);
    await client.query("commit");
    res.json({ success: true, data: rows[0] });
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});

// Delete archives rather than removes: ~40 inbound foreign keys reference
// users(id) and status is constrained to ('Active','Inactive'), so a hard delete
// is impossible and 'Deleted' is not a representable state. status='Inactive'
// already blocks sign-in in /api/auth/login and in authenticate, so revoking
// sessions and pending reset tokens completes the revocation.
router.delete("/api/users/:id", authenticate, requireScope("system.users.disable"), async (req: AuthenticatedRequest, res, next) => {
  if (req.params.id === req.auth!.userId) return res.status(400).json({ success: false, message: "You cannot delete your own account" });
  const client = await pool!.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))");
    const manage = await client.query("select p.id from permissions p where p.key = 'system.permissions.manage' limit 1");
    const managePermissionId = manage.rows[0]?.id as string | undefined;
    if (managePermissionId) {
      const holders = await client.query("select distinct u.id from users u join user_roles ur on ur.user_id = u.id join role_permissions rp on rp.role_id = ur.role_id where rp.permission_id = $1 and u.status = 'Active'", [managePermissionId]);
      if (wouldStripLastManageHolder({ targetHolds: holders.rows.some((r: any) => r.id === req.params.id), otherActiveHolders: holders.rows.filter((r: any) => r.id !== req.params.id).length })) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "Cannot delete the last active user holding system.permissions.manage" }); }
    }
    const { rows } = await client.query("update users set status = 'Inactive', force_password_change = true, updated_at = now() where id = $1 returning id, status", [req.params.id]);
    if (!rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "User not found" }); }
    const sessions = await client.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null returning id", [req.params.id]);
    const resets = await client.query("update password_reset_tokens set used_at = now() where user_id = $1 and used_at is null returning id", [req.params.id]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1,'System','Deleted user',$2,'User',$3,$4)", [req.auth!.userId, req.params.id, JSON.stringify({ status: "Inactive", archived: true }), `Archived: ${sessions.rowCount ?? 0} session(s) and ${resets.rowCount ?? 0} pending reset token(s) revoked; history preserved`]);
    await client.query("commit");
    res.json({ success: true, data: { id: rows[0].id, status: rows[0].status, archived: true, revokedSessions: sessions.rowCount ?? 0, revokedResetTokens: resets.rowCount ?? 0 } });
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});

// Reset Access mints no temporary password and leaves the stored hash intact:
// it revokes every live session and burns pending password_reset_tokens.
// force_password_change is recorded state only — nothing reads it to block
// sign-in, so this cuts access by session revocation, not by invalidating
// the credential.
router.post("/api/users/:id/reset-access", authenticate, requireScope("system.users.edit"), async (req: AuthenticatedRequest, res, next) => {
  const client = await pool!.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query("update users set force_password_change = true, updated_at = now() where id = $1 returning id", [req.params.id]);
    if (!rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "User not found" }); }
    const sessions = await client.query("update sessions set revoked_at = now() where user_id = $1 and revoked_at is null returning id", [req.params.id]);
    const resets = await client.query("update password_reset_tokens set used_at = now() where user_id = $1 and used_at is null returning id", [req.params.id]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1,'System','Reset user access',$2,'User',$3,$4)", [req.auth!.userId, req.params.id, JSON.stringify({ force_password_change: true }), `Revoked ${sessions.rowCount ?? 0} session(s) and ${resets.rowCount ?? 0} pending reset token(s); no password was changed`]);
    await client.query("commit");
    res.json({ success: true, data: { id: rows[0].id, revokedSessions: sessions.rowCount ?? 0, revokedResetTokens: resets.rowCount ?? 0 } });
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});

router.get("/api/roles", authenticate, requireScope("system.roles.view"), async (_req, res, next) => { try { const { rows } = await pool!.query("select r.*, count(distinct ur.user_id)::int user_count, count(distinct rp.permission_id)::int permission_count, coalesce((select jsonb_object_agg(grouped.module, grouped.actions) from (select p.module, jsonb_agg(p.action order by p.action) actions from role_permissions rp2 join permissions p on p.id = rp2.permission_id where rp2.role_id = r.id group by p.module) grouped), '{}'::jsonb) permissions from roles r left join user_roles ur on ur.role_id = r.id left join role_permissions rp on rp.role_id = r.id group by r.id order by r.name"); res.json({ success: true, data: rows }); } catch (error) { next(error); } });
router.post("/api/roles", authenticate, requireScope("system.roles.create"), async (req: AuthenticatedRequest, res, next) => { const parsed = roleSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid role payload", issues: parsed.error.issues }); try { const { rows } = await pool!.query("insert into roles (name, description) values ($1,$2) returning *", [parsed.data.name, parsed.data.description ?? null]); await pool!.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value) values ($1,'System','Created role',$2,'Role',$3)", [req.auth!.userId, rows[0].id, JSON.stringify({ name: rows[0].name })]); res.status(201).json({ success: true, data: rows[0] }); } catch (error) { next(error); } });
router.get("/api/roles/:id/permissions", authenticate, requireScope("system.roles.view"), async (req, res, next) => { try { const { rows } = await pool!.query("select p.*, rp.scope from role_permissions rp join permissions p on p.id = rp.permission_id where rp.role_id = $1 order by p.module, p.resource, p.action", [req.params.id]); res.json({ success: true, data: rows }); } catch (error) { next(error); } });
router.put("/api/roles/:id/permissions", authenticate, requireScope("system.permissions.manage"), async (req: AuthenticatedRequest, res, next) => { const parsed = permissionSchema.safeParse(req.body); if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid permission payload", issues: parsed.error.issues }); const client = await pool!.connect(); try { await client.query("begin"); await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))"); const manage = await client.query("select p.id from permissions p where p.key = 'system.permissions.manage' limit 1"); const managePermissionId = manage.rows[0]?.id as string | undefined; if (managePermissionId) { const holders = await client.query("select role_id from role_permissions where permission_id = $1", [managePermissionId]); const targetHolds = holders.rows.some((r: any) => r.role_id === req.params.id); const otherRolesHold = holders.rows.some((r: any) => r.role_id !== req.params.id); if (wouldStripLastManagePermission({ targetHolds, otherRolesHold, newSetIncludes: parsed.data.permissionIds.includes(managePermissionId) })) { await client.query("rollback"); return res.status(409).json({ success: false, message: "Cannot remove system.permissions.manage from the last role that holds it" }); } } await client.query("delete from role_permissions where role_id = $1", [req.params.id]); if (parsed.data.permissionIds.length) await client.query("insert into role_permissions (role_id, permission_id, scope) select $1, unnest($2::uuid[]), $3", [req.params.id, parsed.data.permissionIds, parsed.data.scope]); await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value) values ($1,'System','Changed role permissions',$2,'Role',$3)", [req.auth!.userId, req.params.id, JSON.stringify(parsed.data)]); await client.query("commit"); res.json({ success: true }); } catch (error) { await client.query("rollback"); next(error); } finally { client.release(); } });

// protect_last_master_admin_change (migration 002) also blocks this rename, but
// only by raising; the explicit check turns it into a 409.
router.put("/api/roles/:id", authenticate, requireScope("system.roles.edit"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = roleUpdateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid role payload", issues: parsed.error.issues });
  const { name, description = null } = parsed.data;
  const client = await pool!.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))");
    const before = await client.query("select id, name, description, is_system from roles where id = $1 for update", [req.params.id]);
    if (!before.rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "Role not found" }); }
    if (before.rows[0].name === "Master Admin" && name !== "Master Admin") {
      const remaining = await client.query("select count(*)::int total from roles where name = 'Master Admin' and is_system");
      if (remaining.rows[0].total <= 1) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "The last Master Admin role is protected" }); }
    }
    const clash = await client.query("select id from roles where id <> $1 and lower(name) = lower($2) limit 1", [req.params.id, name]);
    if (clash.rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "A role with that name already exists" }); }
    const { rows } = await client.query("update roles set name = $2, description = $3 where id = $1 returning *", [req.params.id, name, description]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, previous_value, new_value) values ($1,'System','Updated role',$2,'Role',$3,$4)", [req.auth!.userId, req.params.id, JSON.stringify(before.rows[0]), JSON.stringify(rows[0])]);
    await client.query("commit");
    res.json({ success: true, data: rows[0] });
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});

// user_roles has ON DELETE CASCADE, so the assignment check is what keeps a
// role deletion from silently stripping the role from its members.
router.delete("/api/roles/:id", authenticate, requireScope("system.roles.delete"), async (req: AuthenticatedRequest, res, next) => {
  const client = await pool!.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock(hashtext('opal_line_last_manage_guard'))");
    const role = await client.query("select id, name, is_system from roles where id = $1 for update", [req.params.id]);
    if (!role.rows[0]) { await client.query("rollback").catch(() => undefined); return res.status(404).json({ success: false, message: "Role not found" }); }
    if (role.rows[0].is_system) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "System roles cannot be deleted" }); }
    const assigned = await client.query("select count(*)::int total from user_roles where role_id = $1", [req.params.id]);
    if (assigned.rows[0].total > 0) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: `Role is assigned to ${assigned.rows[0].total} user(s); reassign them before deleting it` }); }
    const manage = await client.query("select p.id from permissions p where p.key = 'system.permissions.manage' limit 1");
    const managePermissionId = manage.rows[0]?.id as string | undefined;
    if (managePermissionId) {
      const holders = await client.query("select role_id from role_permissions where permission_id = $1", [managePermissionId]);
      if (wouldStripLastManagePermission({ targetHolds: holders.rows.some((r: any) => r.role_id === req.params.id), otherRolesHold: holders.rows.some((r: any) => r.role_id !== req.params.id), newSetIncludes: false })) { await client.query("rollback").catch(() => undefined); return res.status(409).json({ success: false, message: "Cannot delete the last role that holds system.permissions.manage" }); }
    }
    await client.query("delete from roles where id = $1", [req.params.id]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, previous_value) values ($1,'System','Deleted role',$2,'Role',$3)", [req.auth!.userId, req.params.id, JSON.stringify(role.rows[0])]);
    await client.query("commit");
    res.json({ success: true, data: { id: req.params.id, deleted: true } });
  } catch (error) { await client.query("rollback").catch(() => undefined); next(error); } finally { client.release(); }
});
router.get("/api/permissions", authenticate, requireScope("system.permissions.view"), async (_req, res, next) => { try { const { rows } = await pool!.query("select * from permissions order by module, resource, action"); res.json({ success: true, data: rows }); } catch (error) { next(error); } });
router.get("/api/users/:id/sessions", authenticate, requireScope("system.users.view"), async (req: AuthenticatedRequest, res, next) => { try { const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500); const { rows } = await pool!.query("select id, device, browser, ip_address, last_activity_at, expires_at, created_at from sessions where user_id = $1 and revoked_at is null order by created_at desc limit $2", [req.params.id, limit]); res.json({ success: true, data: rows }); } catch (error) { next(error); } });

export { router as identityRouter };
