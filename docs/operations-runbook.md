# Operations Runbook — Opal Line Jewelry Billing

Production runbook for the admin-api + billing-web + Railway/PostgreSQL deployment.
Companion to `DEPLOY_NOTES.md` (deployment steps). This document covers the
operational lifecycle: pre-deploy checks, deploy, backup, restore, rollback,
and incident response. Every procedure below is explicit — where a capability
depends on the hosting provider's settings (managed backups, retention) it is
marked **OPERATOR / PROVIDER CONFIGURATION REQUIRED**. Nothing in this file is
assumed to be in place unless a step verifies it.

---

## 1. System map & health endpoints

```
Browser → Vercel (React SPA) ──HTTP──> Railway (Express admin-api) ──> Railway Postgres
                                          │
Shopify webhooks / sync ──────────────────┘
Razorpay checkout / webhooks ─────────────┘
```

| Endpoint | Meaning | Expected |
|---|---|---|
| `GET /health` | Liveness — process is up and answering. | `200` `{"success":true,"data":{"status":"ok"}}` |
| `GET /health/ready` | Readiness — PostgreSQL is reachable (`select 1`). Shopify/Razorpay are intentionally NOT probed. | `200` when ready; `503` `SERVICE_UNAVAILABLE` when the DB is unreachable |

Every response (and all API responses) carries an `x-request-id` header that is
echoed in production error bodies (`requestId`) — use it to correlate
client-reported issues with server logs.

Platform health-check wiring (both OPERATOR / PROVIDER CONFIGURATION REQUIRED):
- Railway: assign the service's health check to `GET /health/ready` if the
  platform exposes one. Liveness is covered by Railway's own restarts; the
  readiness endpoint exists for LB draining. Configure it to fail on non-2xx.
- Vercel: static SPA — no health check needed; monitor the deployed domain.

---

## 2. Pre-deployment checklist

Run every gate below before any production deploy. All must pass.

```powershell
# 1. Test suite (unit + route + security regression)
pnpm --filter admin-api test
# 2. Type checks (whole monorepo)
pnpm --filter admin-api check-types
pnpm check-types
# 3. Build
pnpm --filter admin-api build
# 4. Database invariants
pnpm --filter admin-api exec tsx scripts/audit-db.ts
# 5. Confirm no pending migrations (silence = all applied)
pnpm --filter admin-api db:migrate
# 6. Secret scan: no live tokens/credentials in tracked files or env dumps
#    (grep the diff for shpat_/shpss_/rzp_/*_SECRET etc. — see §7)
```

If any gate fails, fix and re-run before proceeding. A deploy with a red gate is
an incident, not a deploy.

## 3. Deploy

Full steps live in `DEPLOY_NOTES.md`. Summary:

1. **Database first.** Run `pnpm --filter admin-api db:migrate` against the
   production `DATABASE_URL` BEFORE routing traffic to new API code that needs
   the new schema. Migrations are ordered (`001_`…`027_`), idempotent, run each
   in its own transaction, and are never renumbered once applied.
2. **API.** Push to `main`; Railway builds via `railway.toml`
   (`pnpm install --frozen-lockfile && pnpm --filter admin-api... build`, start
   `pnpm --filter admin-api start`). Ops must verify config: `NODE_ENV=production`,
   `DATABASE_URL`, `CORS_ALLOWED_ORIGINS`, Shopify creds set (see table in
   `DEPLOY_NOTES.md` §Step 2.4). Startup fails fast on missing/unsafe config —
   a red deploy with "Refusing to start in production" names the variable only.
3. **Frontend.** Vercel deploys from the repo root (`vercel.json` present);
   set `VITE_API_URL` to the Railway domain.
4. **Post-deploy smoke** (from any machine with network access):

   ```powershell
   $env:SMOKE_BASE_URL = "https://<railway-domain>"
   pnpm --filter admin-api smoke
   ```

   The smoke script fails with a non-zero code if liveness, readiness, the
   not-found handler or the body-parser error path misbehave.

---

## 4. Backup

| Item | What | Responsibility |
|---|---|---|
| **Application data** | The entire business state lives in **PostgreSQL** (SQLite/session caches: sessions are DB rows, rate limits are in-memory per instance and reset on restart). | Back up the database, not the servers. |
| **Env config** | `DATABASE_URL`, Shopify/Razorpay secrets, `CORS_ALLOWED_ORIGINS`, bootstrap creds. | Operator. Stored in Railway/Vercel variables; record which provider holds which var (values never in git). |
| **Code/deploys** | Git history is the recoverable-state record. | Backed up by the git remote. |

**PostgreSQL backup procedure (operator-driven; the platform does not take
application-level dumps on its own — retention/frequency are OPERATOR /
PROVIDER CONFIGURATION REQUIRED):**

```powershell
# From a machine with pg_dump, against the PUBLIC/RW connection string:
$env:PGPASSWORD = "<db-password>"
pg_dump -h <railway-host> -U postgres -d railway -F c -f backup-YYYYMMDD.dump
```

Store dumps off-platform (object storage / local vault). Recommended cadence:
daily full dump + keep at least 14 dumps
(OPERATOR / PROVIDER CONFIGURATION REQUIRED — set the actual schedule and
retention in the operator's backup tooling). Verify a dump is restorable at
least monthly by restoring it to a throwaway database.

Provider-managed options (Railway exposes Postgres backups) are acceptable
**only if** restore is proven — never assume managed backups exist or are
restorable without a test restore.

---

## 5. Restore

1. Stop the API from writing: scale the Railway API service to 0 replicas
   (or revoke its DB access) so no new writes race the restore.
2. **Reset** the target database:

   ```powershell
   $env:PGPASSWORD = "<db-password>"
   # Drop & recreate is the cleanest path on Railway Postgres:
   psql -h <railway-host> -U postgres -d railway -c "drop schema public cascade; create schema public;"
   ```

3. **Restore** the dump:

   ```powershell
   pg_restore -h <railway-host> -U postgres -d railway --no-owner backup-YYYYMMDD.dump
   ```

4. **Re-apply any migrations** newer than the dump (the runner skips already
   recorded files):

   ```powershell
   $env:DATABASE_URL = "<same connection>"
   pnpm --filter admin-api db:migrate
   ```

5. **Verify** before scaling up: `pnpm --filter admin-api exec tsx scripts/audit-db.ts`
   and a manual spot-check of critical tables.
6. Scale the API back up; run the post-deploy smoke check (§3).

Restore makes the DB the state of truth; any changes committed between the dump
and the restore are lost. If the dump is older than the schema, verify each
migration's assumptions (backup freshness is an operator decision).

---

## 6. Rollback

- **API code:** redeploy the previous git tag/commit via Railway (or revert
  `main` and redeploy). The schema is the constraint — rolling back code that
  reads a newer schema is safe; rolling back past a migration is NOT supported
  (migrations are forward-only, additive by convention 001–027).
- **Frontend:** Vercel immediate-deploy the previous commit (instant rollback).
- **Database schema:** if a newly applied migration causes a problem, do NOT
  hand-edit schema_migrations or drop columns. Restore from the pre-deploy
  backup (§5) — that is the supported reverse path.

---

## 7. Incident response

| Symptom | First check | Likely action |
|---|---|---|
| `GET /health` not 200 | Is the process running? OOM? | Railway restart; inspect deploy logs; config validation message ("Refusing to start in production"). |
| `/health/ready` returns 503 | Is Postgres reachable from the API? | Investigate DB connectivity/restart on Railway; check `DATABASE_URL`. Pool recovers on its own once the DB returns (pool `error` listener logs, never crashes). |
| API boots then immediately exits (code 1) | Last log line before exit | `uncaughtException`/`unhandledRejection` log with full error — fix the root cause; this is deliberately fail-fast so restarts stay clean. |
| Client 500 with a `requestId` | Correlate server logs by `requestId` | Unexpected error — the generic body is intentional; the detailed error is in the logs. Check DB errors (pg maps by SQLSTATE, never leaks query text). |
| Shopify sync/webhook failures | Log lines for 5xx HttpError (now logged with `requestId`) | Shopify outage or bad token — webhook signature failures are rejected at the route (fail-closed), not just logged. |
| Razorpay payments failing | Razorpay keys (both set? webhook secret set?) | Config warning mentions the missing var at startup; check Razorpay dashboard. |
| CORS errors in browser | `CORS_ALLOWED_ORIGINS` exact match | API rejects the origin (403) — adjust allowlist on Railway, redeploy. |
| Login "invalid credentials" right after migrate | DB users empty; bootstrap vars set? | Bootstrap only runs while `users` is empty; set bootstrap vars once, log in, remove them. |

Rule: **log first, act second.** Every response has `x-request-id`; every log
line carries correlation context; secrets are redacted at the logger layer as a
final guard.

---

## 8. Logging & observability (what's actually emitted)

| Event | Level | Contains |
|---|---|---|
| Startup | `info` | `port`, `env` |
| Request (each) | `info` | `requestId`, `method`, `path`, `status`, `durationMs` — no headers/bodies/query/ip |
| Deliberate 5xx HttpError | `error` | `requestId`, `err` |
| Unexpected error | `error` | `requestId`, `err` (full detail, server-side only) |
| DB pool error / readiness failure | `error` / per-run | redacted |
| Shutdown signal / drain / force-exit | `info` / `warn` / `error` | `signal`, reason |
| Uncaught exception / rejected promise | `error` | full error, then exit(1) |

Dev uses pino-pretty; production emits newline-delimited JSON (pino) for any
collector (OPERATOR / PROVIDER CONFIGURATION REQUIRED: attach the platform log
collector / retention policy).