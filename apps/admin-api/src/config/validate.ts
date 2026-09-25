// Startup configuration validation.
//
// In production the API must fail fast (before listening) when security-
// critical configuration is missing or unsafe, rather than starting in a
// degraded state that silently drops authentication or security controls.
// Messages identify the missing/offending VARIABLE NAME only — values are
// never echoed.

const PLACEHOLDER_PATTERNS = [/replace[-_ ]with/i, /replace[_ -]?me/i, /changeme/i, /your[-_ ]password/i, /example/i, /^password$/i, /^<.*>$/];

function isPlaceholder(value: string | undefined): boolean {
  if (!value) return true;
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value)) || value.length < 12;
}

export type StartupEnv = {
  NODE_ENV?: string;
  DATABASE_URL?: string;
  CORS_ALLOWED_ORIGINS?: string;
  DEV_AUTH_BYPASS?: string;
  BOOTSTRAP_ADMIN_PASSWORD?: string;
  BOOTSTRAP_MASTER_PASSWORD?: string;
  SHOPIFY_STORE_DOMAIN?: string;
  SHOPIFY_ADMIN_ACCESS_TOKEN?: string;
  SHOPIFY_WEBHOOK_SECRET?: string;
  RAZORPAY_KEY_ID?: string;
  RAZORPAY_KEY_SECRET?: string;
  RAZORPAY_WEBHOOK_SECRET?: string;
  PUBLIC_API_URL?: string;
};

export type ValidationResult = {
  ok: boolean;
  /** Variable names that must be fixed before boot. */
  missing: string[];
  /** Non-fatal but strongly recommended configuration. */
  warnings: string[];
};

// Pure validation over a plain env snapshot so it is unit-testable without
// touching the live process environment.
export function validateProductionConfig(env: StartupEnv): ValidationResult {
  const missing: string[] = [];
  const warnings: string[] = [];

  if (!env.NODE_ENV || env.NODE_ENV !== "production") {
    missing.push("NODE_ENV (must be set to 'production')");
  }
  if (!env.DATABASE_URL) {
    missing.push("DATABASE_URL");
  } else if (!/^postgres(ql)?:\/\//i.test(env.DATABASE_URL)) {
    // A runtime pointed at the wrong engine (e.g. mysql:// or a bare host) will
    // fail at the first query with a confusing error after boot. Catch it here.
    missing.push("DATABASE_URL (must be a postgres:// or postgresql:// connection string)");
  }
  if (!env.CORS_ALLOWED_ORIGINS) {
    // The billing-web frontend is hosted separately from the API, so an empty
    // allowlist means every browser session will be rejected.
    missing.push("CORS_ALLOWED_ORIGINS");
  }
  if (env.DEV_AUTH_BYPASS === "true" || env.DEV_AUTH_BYPASS === "1") {
    missing.push("DEV_AUTH_BYPASS (must be unset or false in production)");
  }
  const bootstrapKeys: (keyof StartupEnv)[] = ["BOOTSTRAP_ADMIN_PASSWORD", "BOOTSTRAP_MASTER_PASSWORD"];
  for (const key of bootstrapKeys) {
    const value = env[key];
    if (value && isPlaceholder(value)) {
      missing.push(`${key} (looks like a placeholder or is shorter than 12 characters)`);
    }
  }
  if (env.SHOPIFY_STORE_DOMAIN || env.SHOPIFY_ADMIN_ACCESS_TOKEN) {
    if (!env.SHOPIFY_WEBHOOK_SECRET) {
      warnings.push("SHOPIFY_WEBHOOK_SECRET (missing — Shopify webhook deliveries will be rejected)");
    }
  }
  const razorpayKeys = [env.RAZORPAY_KEY_ID, env.RAZORPAY_KEY_SECRET].filter(Boolean).length;
  if (razorpayKeys === 1) {
    warnings.push("RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET (only one is set — Razorpay payments are disabled until both are present)");
  } else if (razorpayKeys === 2 && !env.RAZORPAY_WEBHOOK_SECRET) {
    warnings.push("RAZORPAY_WEBHOOK_SECRET (missing — Razorpay webhook reconciliation will be rejected; payment capture via the checkout verification endpoint still works)");
  }
  if (env.PUBLIC_API_URL && !/^https:\/\//i.test(env.PUBLIC_API_URL)) {
    // PUBLIC_API_URL is only consumed by the standalone webhook-registration
    // script, but a wrong value surfaces on deploy as silently unregistered
    // topics — warn at startup rather than discovering it later.
    warnings.push("PUBLIC_API_URL (must be a public https:// URL for Shopify webhook registration — non-TLS or localhost URLs will be rejected by Shopify)");
  }

  return { ok: missing.length === 0, missing, warnings };
}

// Throws an Error that lists the offending variable NAMES (never values) so a
// misconfigured production boot fails loudly instead of degrading silently.
export function assertSafeProductionConfig(env: StartupEnv): ValidationResult {
  const result = validateProductionConfig(env);
  if (!result.ok) {
    throw new Error(
      `Refusing to start in production: missing or unsafe configuration for ${result.missing.join(", ")}. ` +
        "Set these environment variables (see apps/admin-api/.env.example and DEPLOY_NOTES.md) and redeploy.",
    );
  }
  return result;
}
