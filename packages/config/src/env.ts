import "dotenv/config";
import { z } from "zod";

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  // Comma-separated list of browser origins allowed to call the API
  // (e.g. "https://app.opalline.in"). Required in production.
  CORS_ALLOWED_ORIGINS: z.string().min(1).optional(),
  SHOPIFY_STORE_DOMAIN: z.string().min(1).optional(),
  SHOPIFY_ADMIN_ACCESS_TOKEN: z.string().min(1).optional(),
  SHOPIFY_API_VERSION: z.string().regex(/^\d{4}-\d{2}$/).default("2026-07"),
  SHOPIFY_WEBHOOK_SECRET: z.string().min(1).optional(),
  SHOPIFY_LOCATION_ID: z.string().regex(/^gid:\/\/shopify\/Location\/\d+$/).optional(),
  // Per-request timeouts for the Shopify / Razorpay HTTP clients in ms
  // (defaults apply when unset: Shopify and Razorpay both 30000).
  SHOPIFY_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  RAZORPAY_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  // Razorpay TEST-mode payment gateway. Key secret + webhook secret stay
  // server-side only; the public key id is the only value ever sent to the
  // browser (so Razorpay Checkout can be opened).
  RAZORPAY_KEY_ID: z.string().min(1).optional(),
  RAZORPAY_KEY_SECRET: z.string().min(1).optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().min(1).optional(),
  PUBLIC_API_URL: z.string().min(1).optional(),
});

export const env = envSchema.parse(process.env);
