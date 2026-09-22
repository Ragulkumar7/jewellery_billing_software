// Origin allowlist enforcement.
//
// The API authenticates with bearer tokens (never cookies), so browsers do not
// send ambient credentials — CORS is defence-in-depth, not the security
// boundary. Still, an explicit allowlist prevents unknown websites from
// issuing state-changing requests that the browser would otherwise permit and
// from reading responses.
//
// Policy:
//   - Requests WITHOUT an Origin header (curl, server-to-server, same-origin
//     navigation) are allowed through with no CORS headers.
//   - Requests whose Origin is in the allowlist get the exact origin echoed
//     back with the standard headers, and OPTIONS preflights complete.
//   - Requests from any other Origin are rejected with 403. This applies in
//     production even when CORS_ALLOWED_ORIGINS is unset (fail closed).
//
// Allowed origins come from CORS_ALLOWED_ORIGINS (comma-separated). In
// development the localhost Vite origins are allowed by default so local UI
// development keeps working without configuration.

import type { NextFunction, Request, Response } from "express";

export const DEFAULT_DEV_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:4173",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:4173",
];

export const ALLOWED_METHODS = "GET,HEAD,PUT,PATCH,POST,DELETE,OPTIONS";
export const ALLOWED_HEADERS = "Content-Type,Authorization,X-Request-Id";

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export function resolveAllowedOrigins(rawConfig: string | undefined, nodeEnv: string | undefined): string[] {
  const configured = Array.from(
    new Set(
      (rawConfig ?? "")
        .split(",")
        .map(normalizeOrigin)
        .filter(Boolean),
    ),
  );
  if (nodeEnv === "development") {
    return Array.from(new Set([...DEFAULT_DEV_ORIGINS, ...configured]));
  }
  return configured;
}

export function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true; // non-browser / same-origin request
  return allowedOrigins.includes(normalizeOrigin(origin));
}

export function corsAllowlist(allowedOrigins: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.header("origin");
    if (!origin) return next();

    if (!isOriginAllowed(origin, allowedOrigins)) {
      return res.status(403).json({ success: false, message: "Origin not allowed by CORS policy" });
    }

    res.setHeader("Access-Control-Allow-Origin", normalizeOrigin(origin));
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS);
    res.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
    res.setHeader("Access-Control-Max-Age", "86400");

    if (req.method === "OPTIONS") {
      return res.sendStatus(204);
    }
    return next();
  };
}
