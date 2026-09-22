// Brute-force protection for the login endpoint.
//
// Keying is per client IP (behind the Railway proxy, the real client IP after
// one trusted hop). Successful logins reset the counter for that IP so a
// legitimate user who mistypes a few times is never permanently denied, and an
// attacker cannot lock a user out by failing against their identity (no
// per-account lockout exists). Limits are per-instance and in-memory.

import rateLimit from "express-rate-limit";
import type { NextFunction, Request, Response } from "express";

export const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const LOGIN_MAX_ATTEMPTS = 10;

export function createLoginRateLimiter(
  windowMs: number = LOGIN_WINDOW_MS,
  max: number = LOGIN_MAX_ATTEMPTS,
) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    // A successful login means the IP is legitimate — reset its counter so a
    // busy shared IP (office NAT) is not throttled by earlier failed attempts.
    skipSuccessfulRequests: true,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        message: "Too many login attempts. Please try again later.",
        code: "RATE_LIMITED",
      });
    },
  });
}

// Express middleware shape used when tests need to invoke the limiter.
export type RateLimitMiddleware = (req: Request, res: Response, next: NextFunction) => void;

export const loginLimiter = createLoginRateLimiter();

// Storefront media upload protection (S2.3): 30 uploads / 15 min per client
// IP. Unlike the login limiter, successful uploads are NOT skipped — every
// request counts, so a flooding client cannot bypass by making only 2xx
// uploads. The product-row FOR UPDATE lock handles cross-client contention on
// the same product; this limiter throttles per-IP abuse.
export const MEDIA_UPLOAD_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const MEDIA_UPLOAD_MAX = 30;

export function createMediaUploadRateLimiter(
  windowMs: number = MEDIA_UPLOAD_WINDOW_MS,
  max: number = MEDIA_UPLOAD_MAX,
) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req: Request, res: Response) => {
      res.status(429).json({
        success: false,
        message: "Too many image uploads. Please try again later.",
        code: "RATE_LIMITED",
      });
    },
  });
}

export const mediaUploadLimiter = createMediaUploadRateLimiter();
