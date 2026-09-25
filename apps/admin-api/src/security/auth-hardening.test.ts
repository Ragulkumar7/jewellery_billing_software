import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectPasswordHash, userSchema, roleSchema, wouldStripLastManagePermission, wouldStripLastManageHolder } from "../routes/identity.js";
import { escapeCsv } from "../routes/customers.js";

// Batch 4 fixes. F-1 (account_expires_at in authenticate) is enforced in SQL so
// it is pinned with a source-text regression below, matching the existing
// accounts-regression.test.ts convention; F-2..F-5 export pure logic and are
// tested behaviorally.

test("F-2: unknown identity selects a well-formed dummy scrypt hash", () => {
  const dummy = selectPasswordHash(null);
  assert.match(
    dummy,
    /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/,
    "dummy must carry a 16-byte salt and 64-byte derived key so verifyPassword runs full scrypt + timingSafeEqual (no early return)",
  );
});

test("F-2: known user's stored hash is selected for comparison", () => {
  assert.equal(selectPasswordHash({ password_hash: "scrypt:aa:bb" }), "scrypt:aa:bb");
});

test("F-3: userSchema rejects over-long firstName", () => {
  const result = userSchema.safeParse({ firstName: "x".repeat(101), lastName: "", username: "u12345678", email: "a@b.com", password: "password12345", roleId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(result.success, false);
});

test("F-3: userSchema accepts firstName at the 100-char boundary", () => {
  const result = userSchema.safeParse({ firstName: "x".repeat(100), lastName: "", username: "u12345678", email: "a@b.com", password: "password12345", roleId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(result.success, true);
});

test("F-3: userSchema rejects over-long lastName", () => {
  const result = userSchema.safeParse({ firstName: "A", lastName: "y".repeat(101), username: "u12345678", email: "a@b.com", password: "password12345", roleId: "00000000-0000-4000-8000-000000000000" });
  assert.equal(result.success, false);
});

test("F-3: roleSchema rejects over-long description", () => {
  const result = roleSchema.safeParse({ name: "Test Role", description: "z".repeat(501) });
  assert.equal(result.success, false);
});

test("F-3: roleSchema accepts description at the 500-char boundary", () => {
  const result = roleSchema.safeParse({ name: "Test Role", description: "z".repeat(500) });
  assert.equal(result.success, true);
});

test("F-4: last holder of system.permissions.manage cannot be stripped", () => {
  assert.equal(wouldStripLastManagePermission({ targetHolds: true, otherRolesHold: false, newSetIncludes: false }), true);
});

test("F-4: strip is allowed while another role still holds manage", () => {
  assert.equal(wouldStripLastManagePermission({ targetHolds: true, otherRolesHold: true, newSetIncludes: false }), false);
});

test("F-4: keeping manage in the new set is always allowed", () => {
  assert.equal(wouldStripLastManagePermission({ targetHolds: true, otherRolesHold: false, newSetIncludes: true }), false);
});

test("F-4: a role without manage is never blocked", () => {
  assert.equal(wouldStripLastManagePermission({ targetHolds: false, otherRolesHold: false, newSetIncludes: false }), false);
});

test("B5: last active holder of system.permissions.manage cannot be deactivated", () => {
  assert.equal(wouldStripLastManageHolder({ targetHolds: true, otherActiveHolders: 0 }), true);
});

test("B5: deactivation is allowed while another active user still holds manage", () => {
  assert.equal(wouldStripLastManageHolder({ targetHolds: true, otherActiveHolders: 1 }), false);
});

test("B5: deactivating a user without manage is never blocked", () => {
  assert.equal(wouldStripLastManageHolder({ targetHolds: false, otherActiveHolders: 0 }), false);
});

test("F-5: escapeCsv defuses spreadsheet formula injection (=, +, -, @)", () => {
  assert.equal(escapeCsv("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(escapeCsv("+1+2"), "'+1+2");
  assert.equal(escapeCsv("-1"), "'-1");
  assert.equal(escapeCsv("@cmd"), "'@cmd");
});

test("F-5: escapeCsv keeps RFC 4180 quoting and plain passthrough", () => {
  assert.equal(escapeCsv("plain"), "plain");
  assert.equal(escapeCsv("has,comma"), '"has,comma"');
  assert.equal(escapeCsv('has"quote'), '"has""quote"');
  assert.equal(escapeCsv("multi\nline"), '"multi\nline"');
});

test("F-5: escapeCsv handles null, undefined and numbers", () => {
  assert.equal(escapeCsv(null), "");
  assert.equal(escapeCsv(undefined), "");
  assert.equal(escapeCsv(123), "123");
});

test("F-1 regression: authenticate SQL enforces account_expires_at per request", () => {
  const authorizationSource = readFileSync(join(import.meta.dirname, "../middleware/authorization.ts"), "utf-8");
  assert.match(
    authorizationSource,
    /where s\.token_hash = \$1 and s\.revoked_at is null and s\.expires_at > now\(\)\s+and \(u\.account_expires_at is null or u\.account_expires_at > now\(\)\)/,
    "authenticate must reject sessions whose account expired, not only expired sessions",
  );
});