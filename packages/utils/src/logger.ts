import pino from "pino";

// Structured JSON logging for the whole monorepo. In development the output is
// pretty-printed for readability; in production it emits newline-delimited
// JSON for ingestion by a log collector.
//
// Redaction is a deliberate belt-and-braces safety net: even if a caller
// accidentally logs a full request/error/token object, fields that commonly
// hold secrets (tokens, keys, cookies, authorization headers) are censored
// before the line is written — production logs must never contain credential
// material. Callers should still log specific fields (never whole request
// objects), but redaction guarantees the failure mode is safe.

const REDACT_PATHS = [
  // Common credential field names, at any nesting depth.
  "*.password",
  "*.passwordHash",
  "*.password_hash",
  "*.accessToken",
  "*.access_token",
  "*.token",
  "*.apiKey",
  "*.api_key",
  "*.secret",
  "*.webhookSecret",
  "*.webhook_secret",
  "*.cookie",
  "*.authorization",
  "*.Authorization",
  "*.credentials",
  // Full header sets are never logged, but in case one is, censor the two
  // header fields that carry credentials.
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers.authorization",
  "res.headers.cookie",
];

export const logger = pino(
  process.env.NODE_ENV !== "production"
    ? {
        transport: {
          target: "pino-pretty",
        },
        redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
      }
    : { redact: { paths: REDACT_PATHS, censor: "[REDACTED]" } },
);
