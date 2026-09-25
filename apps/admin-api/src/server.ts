import { env } from "@repo/config/env";
import { logger } from "@repo/utils/logger";
import { assertSafeProductionConfig } from "./config/validate.js";
import { app } from "./app.js";
import { pool } from "./db/pool.js";
import { createGracefulShutdown } from "./shutdown.js";
import type { Server } from "node:http";

const port = Number(process.env.PORT) || 4000;

if (env.NODE_ENV === "production") {
  const validation = assertSafeProductionConfig(process.env);
  for (const warning of validation.warnings) {
    logger.warn(warning);
  }
}

const server: Server = app.listen(port, () => {
  logger.info({ port, env: env.NODE_ENV }, "Admin API listening");
});

// Graceful shutdown: drain in-flight requests, close the pool, then exit.
// Idempotent — repeated signals during a drain are ignored, and a bounded
// force-exit timer prevents hanging past the platform's grace period. See
// src/shutdown.ts for the behavior contract and its tests.
const graceful = createGracefulShutdown({
  closeServer: (callback) => {
    server.closeIdleConnections();
    server.close(callback);
  },
  closeResources: async () => {
    if (pool) await pool.end().catch(() => {});
  },
  log: logger,
});

// Process-level safety nets. Both log the full error and then exit(1) so the
// orchestrator can restart the process in a known state. Never continue
// serving after an uncaught exception / unhandled rejection — the process
// invariants are unknown at that point (Express 5 already routes async route
// rejections to the error handler, so these only fire for genuine escapes).
process.on("uncaughtException", (error) => {
  logger.error({ err: error }, "Uncaught exception — exiting");
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection — exiting");
  process.exit(1);
});

process.on("SIGTERM", () => graceful.shutdown("SIGTERM"));
process.on("SIGINT", () => graceful.shutdown("SIGINT"));
