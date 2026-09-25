// Per-request access log for production observability.
//
// Logs exactly the fields operators need to trace a request end to end:
// correlation/request id (set by request-context), HTTP method, route path,
// response status and time-to-complete. It deliberately logs NOTHING else —
// no headers (Authorization/Cookie would leak tokens), no query string, no
// request/response body, no client ip (kept out of logs by design; audit
// records already capture it where required). Secrets are additionally
// censored by the logger's redaction config as a safety net.

import { performance } from "node:perf_hooks";
import type { NextFunction, Request, Response } from "express";
import { logger } from "@repo/utils/logger";

export type RequestLogLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
};

// Factory so tests can inject a capture logger (RateLimit middleware does the
// same). The default instance uses the shared repo logger.
export function createRequestLog(log: RequestLogLogger = logger) {
  return function requestLog(req: Request, res: Response, next: NextFunction): void {
    const startedAt = performance.now();

    res.on("finish", () => {
      const durationMs = Number((performance.now() - startedAt).toFixed(1));
      log.info(
        {
          requestId: req.id,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs,
        },
        "request complete",
      );
    });

    next();
  };
}

export const requestLog = createRequestLog();