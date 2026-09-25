import type { NextFunction, Request, Response } from "express";
import { logger } from "@repo/utils/logger";
import { isHttpError } from "./http-error.js";

// Error classification and safe responses.
//
// Rules:
//   - HttpError (deliberate business-rule errors raised by route/service code)
//     → returned with its status and hand-written, safe message. These are
//     expected outcomes ("Insufficient stock for X") that users must see.
//   - body-parser style errors (malformed JSON, oversized body) → original
//     status with a safe generic message.
//   - PostgreSQL driver errors → mapped to safe 4xx responses by SQLSTATE
//     class (never returning query/constraint text to the client).
//   - Everything else is an unexpected internal error: full detail is logged
//     server-side, and in production the client receives only a generic
//     message plus the request id for correlation. Raw messages (which may
//     contain SQL, file paths, connection strings or stack traces) are never
//     returned to production clients.

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function pgSafeResponse(code: string): { status: number; message: string } {
  switch (code) {
    case "23505":
      return { status: 409, message: "A record with the same unique value already exists" };
    case "23503":
      return { status: 409, message: "This operation conflicts with an existing record" };
    case "23502":
      return { status: 400, message: "A required value is missing" };
    case "23514":
      return { status: 400, message: "The supplied value violates a business rule" };
    case "P0001":
      // RAISE EXCEPTION from our own triggers — the message is authored by us.
      return { status: 400, message: "" }; // message filled from error below
    case "22P02":
      return { status: 400, message: "Invalid or malformed identifier" };
    default:
      if (/^22/.test(code)) return { status: 400, message: "Invalid input value" };
      return { status: 500, message: "" }; // unexpected DB failure — generic below
  }
}

export function errorHandler(err: Error, req: Request, res: Response, _next: NextFunction): void {
  const requestId = req.id;

  // ---- Deliberate business errors ------------------------------------------
  if (isHttpError(err)) {
    if (res.headersSent) return;
    // 5xx HttpErrors (e.g. a 503 from Shopify being unreachable) are
    // operational signals, not expected business outcomes — log them with the
    // request id for correlation even though the message itself stays safe.
    if (err.status >= 500) {
      logger.error({ requestId, err }, "HttpError with 5xx status");
    }
    const code = err.status === 404 ? "NOT_FOUND" : err.status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST";
    res.status(err.status).json({ success: false, message: err.message, code });
    return;
  }

  // ---- Body parsing errors (malformed JSON / oversized payload) ------------
  const parsed = err as Error & { status?: number; type?: string };
  if (typeof parsed.type === "string" && typeof parsed.status === "number") {
    if (res.headersSent) return;
    const tooLarge = parsed.status === 413;
    res.status(parsed.status).json({
      success: false,
      message: tooLarge ? "Request body too large" : "Malformed request body",
      code: tooLarge ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST",
    });
    return;
  }

  // ---- PostgreSQL errors ----------------------------------------------------
  const pgError = err as Error & { code?: string };
  if (typeof pgError.code === "string") {
    const mapped = pgSafeResponse(pgError.code);
    const message = mapped.message || (pgError.code === "P0001" ? err.message : "Internal server error");
    const status = mapped.status >= 500 ? 500 : mapped.status;
    if (isProduction() && status >= 500) {
      logger.error({ requestId, err }, "Database error");
      res.status(500).json({
        success: false,
        message: "Internal server error",
        code: "INTERNAL_ERROR",
        requestId,
      });
      return;
    }
    if (res.headersSent) return;
    res.status(status).json({ success: false, message, code: pgError.code });
    return;
  }

  // ---- Unexpected internal errors ------------------------------------------
  logger.error({ requestId, err }, "Unhandled error");

  if (res.headersSent) return;
  res.status(500).json({
    success: false,
    message: isProduction() ? "Internal server error" : err.message || "Internal server error",
    code: "INTERNAL_ERROR",
    ...(requestId ? { requestId } : {}),
  });
}
