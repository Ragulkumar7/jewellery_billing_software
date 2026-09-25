import compression from "compression";
import express, { type Express, type Request } from "express";
import helmet from "helmet";
import { env } from "@repo/config/env";
import { corsAllowlist, resolveAllowedOrigins } from "./middleware/cors.js";
import { errorHandler } from "./middleware/error-handler.js";
import { notFoundHandler } from "./middleware/not-found.js";
import { requestContext } from "./middleware/request-context.js";
import { requestLog } from "./middleware/request-log.js";
import { routes } from "./routes/index.js";

export const app: Express = express();

// The deployment runs behind the Railway reverse proxy; trusting a single hop
// makes req.ip (used by the login rate limiter and audit logs) the real client
// address. Only enabled in production where the proxy is guaranteed — in local
// development clients must not be able to spoof X-Forwarded-For.
if (env.NODE_ENV === "production") {
  app.set("trust proxy", 1);
}

app.use(helmet());
app.use(requestContext);
// One structured access-log line per request (method/path/status/duration +
// correlation id, nothing else). Placed after request-context so the id is set,
// and before the body parsers so it also covers malformed-body 400s.
app.use(requestLog);

// Origin allowlist. Production origins come from CORS_ALLOWED_ORIGINS
// (comma-separated); local development defaults to the Vite localhost origins.
app.use(corsAllowlist(resolveAllowedOrigins(env.CORS_ALLOWED_ORIGINS, env.NODE_ENV)));

app.use(compression());

// Capture the raw request body for Shopify webhook HMAC verification while
// enforcing a sane payload ceiling. The bulk of API payloads are invoice/order
// bodies far below 1 MB; Shopify webhook payloads are well under this too.
const captureRawBody = (req: Request, _res: express.Response, buffer: Buffer) => {
  (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer);
};
app.use(express.json({ limit: "1mb", verify: captureRawBody }));
app.use(express.urlencoded({ limit: "100kb", extended: false }));

app.use(routes);

app.use(notFoundHandler);
app.use(errorHandler);
