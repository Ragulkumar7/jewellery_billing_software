import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextFunction, Response } from "express";
import { shouldDevAuthBypass, requirePermission, requireScope, scopeFilter, authenticate, type AuthenticatedRequest } from "../middleware/authorization.js";
import { effectiveScope, resolvePermissions } from "./scopes.js";

test("authorization: dev auth bypass is fail-closed by construction", () => {
  // Only development + explicit flag activates the bypass.
  assert.equal(shouldDevAuthBypass("development", "true"), true);
  // Production with the flag set must never activate.
  assert.equal(shouldDevAuthBypass("production", "true"), false);
  // An unset NODE_ENV (the fail-open trap) must never activate.
  assert.equal(shouldDevAuthBypass(undefined, "true"), false);
  // Test environment with the flag set must never activate.
  assert.equal(shouldDevAuthBypass("test", "true"), false);
  // Flag unset/false in development must never activate.
  assert.equal(shouldDevAuthBypass("development", undefined), false);
  assert.equal(shouldDevAuthBypass("development", "false"), false);
  assert.equal(shouldDevAuthBypass("development", "1"), false);
});

test("authorization: requirePermission rejects a user without the permission (403)", () => {
  const middleware = requirePermission("system.settings.edit");
  const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["dashboard.view"]) } } as AuthenticatedRequest;
  let statusCode = 0;
  let body: any = null;
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(payload: any) { body = payload; return this; },
  } as unknown as Response;
  middleware(req, res, () => assert.fail("next must not be called for an unauthorized user"));
  assert.equal(statusCode, 403);
  assert.equal(body.message, "Missing permission: system.settings.edit");
});

test("authorization: requirePermission allows a user holding the permission", () => {
  const middleware = requirePermission("system.settings.edit");
  const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["system.settings.edit"]) } } as AuthenticatedRequest;
  let calledNext = false;
  middleware(req, {} as Response, () => { calledNext = true; });
  assert.equal(calledNext, true);
});

test("authorization: requirePermission allows the wildcard permission", () => {
  const middleware = requirePermission("anything.at.all");
  const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["*"]) } } as AuthenticatedRequest;
  let calledNext = false;
  middleware(req, {} as Response, () => { calledNext = true; });
  assert.equal(calledNext, true);
});

test("authorization: requirePermission rejects an unauthenticated request", () => {
  const middleware = requirePermission("reports.sales.view");
  const req = {} as AuthenticatedRequest;
  let statusCode = 0;
  middleware(req, { status(code: number) { statusCode = code; return this; }, json() { return this; } } as unknown as Response, () => assert.fail("must not pass"));
  assert.equal(statusCode, 403);
});

function fakeReq(): AuthenticatedRequest {
  return { header: () => undefined } as unknown as AuthenticatedRequest;
}

function fakeRes() {
  return { status(code: number) { (this as any).code = code; return this; }, json() { return this; } } as unknown as Response;
}

test("authorization: dev bypass grants a wildcard session without a token (dev only wiring)", async () => {
  const previousNode = process.env.NODE_ENV;
  const previousFlag = process.env.DEV_AUTH_BYPASS;
  process.env.NODE_ENV = "development";
  process.env.DEV_AUTH_BYPASS = "true";
  try {
    const req = fakeReq();
    let nextCalled = false;
    await authenticate(req, fakeRes(), () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(req.auth?.permissions.has("*"), true);
    assert.equal(req.auth?.sessionId, "development");
  } finally {
    if (previousNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNode;
    if (previousFlag === undefined) delete process.env.DEV_AUTH_BYPASS;
    else process.env.DEV_AUTH_BYPASS = previousFlag;
  }
});

test("authorization: resolvePermissions keeps only granted keys and broadest scope", () => {
  const { permissions, scopes } = resolvePermissions([
    { key: "sales.invoice.view", scope: "all" },
    { key: "sales.invoice.view", scope: "own" },
    { key: "sales.invoice.create", scope: "own" },
    { key: "system.settings.edit", scope: "branch" },
  ]);
  assert.deepEqual([...permissions].sort(), ["sales.invoice.create", "sales.invoice.view", "system.settings.edit"]);
  assert.equal(scopes.get("sales.invoice.view"), "all");
  assert.equal(scopes.get("sales.invoice.create"), "own");
  assert.equal(scopes.get("system.settings.edit"), "branch");
});

test("authorization: resolvePermissions falls back to all for unknown scope strings", () => {
  const { scopes } = resolvePermissions([{ key: "x.view", scope: "everything" }]);
  assert.equal(scopes.get("x.view"), "all");
});

test("authorization: effectiveScope is all for unknown permission and wildcard", () => {
  assert.equal(effectiveScope(undefined, "x.view"), "all");
  assert.equal(effectiveScope(new Map(), "x.view"), "all");
  assert.equal(effectiveScope(new Map([["*", "all"]]), "x.view"), "all");
  assert.equal(effectiveScope(new Map([["x.view", "own"]]), "x.view"), "own");
});

test("authorization: requireScope rejects missing permission (403)", () => {
  const mw = requireScope("sales.invoice.view", "i.salesperson_id");
  const req = { auth: { permissions: new Set(["dashboard.view"]), scopes: new Map() } } as unknown as AuthenticatedRequest;
  let status = 0;
  mw(req, { status(c: number) { status = c; return this; }, json() { return this; } } as unknown as Response, () => assert.fail());
  assert.equal(status, 403);
});

test("authorization: requireScope rejects unsupported branch/warehouse/team scopes (403 fail-closed)", () => {
  for (const scope of ["branch", "warehouse", "team"]) {
    const mw = requireScope("sales.invoice.view", "i.salesperson_id");
    const req = { auth: { permissions: new Set(["sales.invoice.view"]), scopes: new Map([["sales.invoice.view", scope]]) } } as unknown as AuthenticatedRequest;
    let status = 0;
    let msg = "";
    mw(req, { status(c: number) { status = c; return this; }, json(b: any) { msg = b.message; return this; } } as unknown as Response, () => assert.fail());
    assert.equal(status, 403);
    assert.match(msg, /not supported/);
  }
});

test("authorization: requireScope rejects own on a resource without an owner column", () => {
  const mw = requireScope("sales.customer.view");
  const req = { auth: { permissions: new Set(["sales.customer.view"]), scopes: new Map([["sales.customer.view", "own"]]) } } as unknown as AuthenticatedRequest;
  let status = 0;
  mw(req, { status(c: number) { status = c; return this; }, json() { return this; } } as unknown as Response, () => assert.fail());
  assert.equal(status, 403);
});

test("authorization: requireScope allows all and own-with-column", () => {
  for (const scope of ["all", "own"]) {
    const mw = requireScope("sales.invoice.view", "i.salesperson_id");
    const req = { auth: { permissions: new Set(["sales.invoice.view"]), scopes: new Map([["sales.invoice.view", scope]]) } } as unknown as AuthenticatedRequest;
    let passed = false;
    mw(req, {} as Response, () => { passed = true; });
    assert.equal(passed, true);
  }
});

test("authorization: scopeFilter returns empty for all-scope callers", () => {
  const req = { auth: { userId: "u1", permissions: new Set(["sales.invoice.view"]), scopes: new Map([["sales.invoice.view", "all"]]) } } as unknown as AuthenticatedRequest;
  const params: unknown[] = [];
  assert.equal(scopeFilter(req, "sales.invoice.view", "i.salesperson_id", params), "");
  assert.deepEqual(params, []);
});

test("authorization: scopeFilter emits owner predicate for own-scope callers and binds the user", () => {
  const req = { auth: { userId: "u1", permissions: new Set(["sales.invoice.view"]), scopes: new Map([["sales.invoice.view", "own"]]) } } as unknown as AuthenticatedRequest;
  const params: unknown[] = [];
  const sql = scopeFilter(req, "sales.invoice.view", "i.salesperson_id", params);
  assert.equal(sql, "i.salesperson_id = $1");
  assert.deepEqual(params, ["u1"]);
});

test("authorization: scopeFilter slots into an existing where builder", () => {
  const req = { auth: { userId: "u9", permissions: new Set(["sales.invoice.view"]), scopes: new Map([["sales.invoice.view", "own"]]) } } as unknown as AuthenticatedRequest;
  const conditions = ["i.status = $1"];
  const params: unknown[] = ["Active"];
  const sql = scopeFilter(req, "sales.invoice.view", "i.salesperson_id", params);
  if (sql) conditions.push(sql);
  assert.deepEqual(conditions, ["i.status = $1", "i.salesperson_id = $2"]);
  assert.deepEqual(params, ["Active", "u9"]);
});

test("authorization: missing token without the bypass is never silently granted", async () => {
  const previousNode = process.env.NODE_ENV;
  const previousFlag = process.env.DEV_AUTH_BYPASS;
  process.env.NODE_ENV = "test";
  process.env.DEV_AUTH_BYPASS = "true";
  try {
    const req = fakeReq();
    const res = fakeRes();
    let calledNext = false;
    await authenticate(req, res, () => { calledNext = true; });
    // No token and no bypass: the request must be rejected (401 when no DB is
    // configured, or an error path when the pool exists) — never authenticated.
    assert.equal(req.auth, undefined);
    assert.equal(calledNext || (res as any).code >= 400, true);
  } finally {
    if (previousNode === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNode;
    if (previousFlag === undefined) delete process.env.DEV_AUTH_BYPASS;
    else process.env.DEV_AUTH_BYPASS = previousFlag;
  }
});
