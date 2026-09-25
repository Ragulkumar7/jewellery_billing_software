// Operational smoke check against a running admin-api instance.
//
// Verifies the production-critical surfaces without mutating any data:
//   - GET  /health            → 200 (liveness)
//   - GET  /health/ready      → 200 (readiness — PostgreSQL reachable)
//   - GET  /api/<unknown>     → 404 (central not-found handler wired)
//   - POST /api/auth/login {  → 400 (body-parser error path; malformed JSON is
//                               rejected before any auth logic runs)
//
// Usage:
//   SMOKE_BASE_URL=http://localhost:4000 pnpm --filter admin-api smoke
//   SMOKE_BASE_URL=https://<railway-domain> pnpm --filter admin-api smoke
//
// Exits non-zero on the first failed check so it can gate a deploy pipeline.

const BASE_URL = (process.env.SMOKE_BASE_URL ?? "http://localhost:4000").replace(/\/+$/, "");

async function check(name: string, fn: () => Promise<boolean>): Promise<void> {
  let ok = false;
  try {
    ok = await fn();
  } catch {
    ok = false;
  }
  if (!ok) {
    console.error(`FAIL: ${name}`);
    process.exit(1);
  }
  console.log(`ok:   ${name}`);
}

async function statusOf(path: string, init?: RequestInit): Promise<number> {
  const response = await fetch(`${BASE_URL}${path}`, init);
  return response.status;
}

async function run(): Promise<void> {
  await check("GET /health returns 200 (liveness)", async () => (await statusOf("/health")) === 200);

  await check("GET /health/ready returns 200 (readiness — DB up)", async () => (await statusOf("/health/ready")) === 200);

  await check("GET /api/__smoke_unknown__ returns 404 (not-found handler)", async () => (await statusOf("/api/__smoke_unknown__")) === 404);

  await check("POST /api/auth/login with malformed JSON returns 400 (body-parser error path)", async () => {
    const response = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ not-json",
    });
    return response.status === 400;
  });

  console.log("smoke: all checks passed");
}

void run().catch((error: unknown) => {
  console.error(`FAIL: unexpected error during smoke check: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});