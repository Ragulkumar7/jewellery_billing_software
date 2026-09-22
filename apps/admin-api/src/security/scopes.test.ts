import { test } from "node:test";
import assert from "node:assert/strict";
import { SCOPE_VALUES, isEnforceable, rankScope, resolveScope, scopeAllowsAccess, scopePredicate, type Scope } from "./scopes.js";

test("scopes: rank is total and all > branch > warehouse > team > own", () => {
  assert.equal(rankScope("all"), 4);
  assert.equal(rankScope("branch"), 3);
  assert.equal(rankScope("warehouse"), 2);
  assert.equal(rankScope("team"), 1);
  assert.equal(rankScope("own"), 0);
  // every valid scope has a defined rank (no implicit undefined)
  for (const s of SCOPE_VALUES) assert.notEqual(rankScope(s), undefined);
});

test("scopes: resolveScope picks the broadest granted scope", () => {
  assert.equal(resolveScope(["own"]), "own");
  assert.equal(resolveScope(["all"]), "all");
  assert.equal(resolveScope(["own", "branch"]), "branch");
  assert.equal(resolveScope(["team", "own", "warehouse"]), "warehouse");
  assert.equal(resolveScope(["own", "all", "team"]), "all");
});

test("scopes: resolveScope is stable under ordering (union semantics)", () => {
  assert.equal(resolveScope(["own", "all"]), resolveScope(["all", "own"]));
  assert.equal(resolveScope(["team", "branch"]), resolveScope(["branch", "team"]));
});

test("scopes: resolveScope fails closed on an empty grant set", () => {
  assert.equal(resolveScope([]), "own");
});

test("scopes: only all and own are enforceable in the current schema", () => {
  assert.equal(isEnforceable("all"), true);
  assert.equal(isEnforceable("own"), true);
  for (const s of ["branch", "warehouse", "team"] as const) assert.equal(isEnforceable(s), false);
});

test("scopes: scopeAllowsAccess admits only enforceable scopes", () => {
  assert.equal(scopeAllowsAccess("all"), true);
  assert.equal(scopeAllowsAccess("own"), true);
  assert.equal(scopeAllowsAccess("branch"), false);
  assert.equal(scopeAllowsAccess("warehouse"), false);
  assert.equal(scopeAllowsAccess("team"), false);
});

test("scopes: all scope produces no SQL fragment and no params", () => {
  assert.deepEqual(scopePredicate("all", "o.created_by", "u1", 1), { sql: "", params: [] });
});

test("scopes: own scope binds the user to the owner column at the given param index", () => {
  assert.deepEqual(scopePredicate("own", "o.created_by", "u1", 3), { sql: "o.created_by = $3", params: ["u1"] });
  assert.deepEqual(scopePredicate("own", "i.salesperson_id", "u2", 1), { sql: "i.salesperson_id = $1", params: ["u2"] });
});

test("scopes: own scope with a null acting user (dev bypass) matches nothing", () => {
  // null userId -> SQL NULL inequality -> no row matches -> fail closed
  assert.deepEqual(scopePredicate("own", "o.created_by", null, 1), { sql: "o.created_by = $1", params: [null] });
});

test("scopes: unsupported scopes yield a deny-all fragment (1 = 0) and no params", () => {
  for (const s of ["branch", "warehouse", "team"] as const) {
    assert.deepEqual(scopePredicate(s, "o.created_by", "u1", 1), { sql: "1 = 0", params: [] });
  }
});

test("scopes: predicate slots into an existing where builder via paramIndex", () => {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const pushId = (p: unknown) => { params.push(p); return params.length; };
  const owner = (scope: Scope) => scopePredicate(scope, "o.created_by", "u99", pushId("u99"));
  conditions.push(`o.status = $${pushId("Active")}`);
  const pred = owner("own");
  if (pred.sql) conditions.push(pred.sql);
  for (const p of pred.params) params.push(p);
  assert.deepEqual(conditions, ["o.status = $1", "o.created_by = $2"]);
  assert.deepEqual(params, ["Active", "u99", "u99"]);
});