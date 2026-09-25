# How to Run This Project

Quick guide so you don't need to ask. Everything below was verified working on this machine.

## Quick Start (the short version)

Open **two terminals** at the project root (`C:\Users\ksc\Desktop\jewelry-erp`) and run:

```bash
# Terminal 1 — API
pnpm --filter admin-api dev

# Terminal 2 — Frontend
pnpm --filter billing-web dev
```

Then open:

- **Billing UI:** http://localhost:5173
- **API:** http://localhost:4000 (test: http://localhost:4000/api/auth/me → `{"success":true,...}`)

That's it. If you just need to run it, stop here.

---

## Prerequisites (already set up on this machine)

| Requirement | Status | Notes |
|---|---|---|
| PostgreSQL running on port 5432 | ✅ | Must be running before the API starts |
| `apps/admin-api/.env` | ✅ | Contains `DATABASE_URL`, bootstrap admin creds, Shopify creds |
| Node deps installed (`node_modules`) | ✅ | Re-run `pnpm install` if you pull new code with new deps |
| DB schema/migrations applied | ✅ | 36 tables; re-apply only after migration files change |

### First-time setup (only if on a fresh machine)

```bash
pnpm install
pnpm --filter admin-api db:migrate
```

Set up `apps/admin-api/.env` (copy from `.env.example`):

```env
DATABASE_URL=postgres://user:pass@localhost:5432/opal_line_jewelry
BOOTSTRAP_ADMIN_EMAIL=...     # only for first login when DB has no users
BOOTSTRAP_ADMIN_PASSWORD=...  # then remove from .env
DEV_AUTH_BYPASS=true          # dev-only: auto-authenticated API access
```

---

## Commands Cheat Sheet

| Command | What it does |
|---|---|
| `pnpm --filter admin-api dev` | API dev server on **port 4000** (auto-reloads on change) |
| `pnpm --filter billing-web dev` | Vite frontend on **port 5173** (auto-reloads on change) |
| `pnpm dev` | Starts **both** via turbo (one command, both terminals' output in one) |
| `pnpm --filter admin-api db:migrate` | Apply pending SQL migrations from `infra/postgres/migrations` |
| `pnpm build` | Build all apps/packages |
| `pnpm lint` | Lint everything |
| `pnpm check-types` | Type-check everything |

---

## Useful Details

- **Login:** `DEV_AUTH_BYPASS=true` is set, so the API auto-authenticates in dev — no login screen friction. Real bootstrap credentials are in `apps/admin-api/.env` (`BOOTSTRAP_*`), used only when the DB has zero users.
- **Shopify:** Credentials are already in `.env`. Status/sync endpoints live under `/api/shopify/*`.
- **Ports:** API = `4000`, Web = `5173`. Change `PORT` in `.env`; Vite port via `--port` flag.
- **Health endpoints:** `GET /health` (liveness — always 200 while the process runs) and
  `GET /health/ready` (readiness — 200 when PostgreSQL is reachable, `503` otherwise;
  Shopify/Razorpay are intentionally not probed). Test: `http://localhost:4000/health` →
  `{"success":true,"data":{"status":"ok"}}`.
- **Smoke check:** with the API running, `SMOKE_BASE_URL=http://localhost:4000 pnpm --filter admin-api smoke`
  verifies liveness, readiness, the 404 handler and the body-parser error path against the live server
  (exits non-zero on any failure). Full ops lifecycle procedures: `docs/operations-runbook.md`.
- **If the API crashes on startup**, it's almost always: PostgreSQL not running (start it) or a bad `DATABASE_URL`.
- **If the frontend shows API errors**, make sure the API terminal is still running — Vite and Express are separate processes.

## Security & configuration notes (Batch 7)

- **CORS:** the API only answers browser requests from allowed origins. In development the Vite origins (`http://localhost:5173`, `http://localhost:4173`) are allowed by default. In production set `CORS_ALLOWED_ORIGINS` to the comma-separated frontend origin(s) — startup fails fast without it.
- **Login throttling:** `/api/auth/login` is rate limited per IP (10 attempts / 15 minutes; a successful login resets the counter). No account-lockout mechanism exists.
- **Production config:** with `NODE_ENV=production` the API refuses to start when required config is missing (`DATABASE_URL`, `CORS_ALLOWED_ORIGINS`), when `DEV_AUTH_BYPASS=true`, or when a bootstrap password looks like a placeholder. Error messages name the variable only — never its value.
- **Bootstrap:** the first-account bootstrap only runs while the `users` table is completely empty, so it cannot mint accounts on a live system.
- **Errors:** in production, unexpected errors return a generic message plus `requestId`; details are logged server-side. Deliberate business-rule errors keep their readable message.
- **Security headers (API):** `helmet` is applied globally — the API responds with `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `X-Frame-Options`, and the other standard headers on every response.
- **CSP decision (frontend):** the Vite SPA is static on Vercel, so `helmet` does not cover it and no `Content-Security-Policy` header is sent today. Deliberate decision for Batch 7: **no CSP is enforced on the SPA**, because (1) the app loads no third-party scripts/fonts and renders no user-provided HTML (React escapes by default), so the realistic exploit surface is minimal; and (2) a strict CSP would break Vite's inline-module dev pipeline and could break the live app for zero current benefit. If third-party scripts are ever added, add a CSP via `vercel.json` `headers` (not a meta tag) and re-test.
- **Sessions:** login returns a raw token (stored in the browser only); the server stores only its sha-256 hash. Sessions expire **8 hours** after creation and enforcement happens inside the auth query (`expires_at > now()`, `revoked_at is null`, user `status = 'Active'`) on every request — so expiry, logout, user deactivation, and the "revoke sessions" admin action all take effect immediately, with no in-memory state to go stale.
- **Security test coverage (94 tests, 10 files):** the six `src/security/*.test.ts` files cover the security boundary directly — authorization/permission enforcement and dev-bypass fail-closed (7), production config validation incl. no secrets in error messages (9), CORS allowlist incl. fail-closed empty config (8), error-response hygiene: production hides raw messages, PG errors map by SQLSTATE without leaking query text, no double-respond (9), login rate limiting incl. reset-on-success (2), and Shopify webhook HMAC acceptance/tamper/fail-closed plus route-level rejection (5). The four `src/services/*.test.ts` files lock the business invariants that attackers could otherwise exploit through crafted prices/quantities: canonical pricing formula (16), stock movements (9), sales returns incl. audit-log assertion (23), accounting rules (8). Known boundary: per-permission data *scopes* (own/team/branch/warehouse) are stored but not yet enforced — documented in the Batch 7 report.

## Stopping

`Ctrl+C` in each terminal. That's all — no cleanup needed.

## One-Liner (start both, backgrounded)

If you want both up without two terminals, from the project root:

```bash
pnpm dev
```

Run it in one terminal; both servers run under it. `Ctrl+C` stops both.