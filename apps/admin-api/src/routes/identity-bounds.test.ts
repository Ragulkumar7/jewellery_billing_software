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