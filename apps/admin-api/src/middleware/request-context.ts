import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id?: string;
    }
  }
}

// Assigns a correlation/request id to every request and echoes it on the
// response so operators can correlate client-reported errors with server logs.
// In production the id is also included in error responses.
export function requestContext(req: Request, res: Response, next: NextFunction) {
  const incoming = req.header("x-request-id");
  const id = incoming && /^[A-Za-z0-9-]{1,64}$/.test(incoming) ? incoming : randomUUID();
  req.id = id;
  res.setHeader("x-request-id", id);
  next();
}
