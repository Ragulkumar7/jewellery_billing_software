import { Router, type Router as RouterType } from "express";
import type { Request, Response } from "express";
import type { ApiResponse } from "@repo/types/api";
import { databaseReady } from "../db/pool.js";

// Health endpoints.
//
// - GET /health           Liveness: the process is up and able to respond.
//                         Deliberately checks nothing else, so an orchestrator
//                         can restart an instance that cannot even answer.
// - GET /health/ready     Readiness: the API can serve real traffic — its
//                         critical dependency (PostgreSQL) is reachable.
//                         Returns 503 (non-success) when the database is
//                         unavailable so load balancers/orchestrators stop
//                         routing traffic to it. Shopify / Razorpay are
//                         intentionally NOT part of readiness: they are
//                         external optional services whose outage must not
//                         take the API out of rotation.
//
// Both stay lightweight (single `select 1`, no heavy queries) and never expose
// connection strings, stack traces or other internals.

export type DatabaseHealthCheck = () => Promise<boolean>;

// Factory so tests can inject a controllable database check.
export function createHealthRouter(checkDatabase: DatabaseHealthCheck = databaseReady): RouterType {
  const router: RouterType = Router();

  router.get("/health", (_req: Request, res: Response) => {
    const response: ApiResponse<{ status: "ok" }> = { success: true, data: { status: "ok" } };
    res.json(response);
  });

  router.get("/health/ready", async (_req: Request, res: Response) => {
    const ready = await checkDatabase().catch(() => false);
    if (!ready) {
      res.status(503).json({
        success: false,
        message: "Unavailable while a required dependency is unreachable",
        code: "SERVICE_UNAVAILABLE",
      });
      return;
    }
    const response: ApiResponse<{ status: "ok" }> = { success: true, data: { status: "ok" } };
    res.json(response);
  });

  return router;
}

export const healthRouter: RouterType = createHealthRouter();
