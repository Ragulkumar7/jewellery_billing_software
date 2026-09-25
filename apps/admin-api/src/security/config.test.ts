import { test } from "node:test";
import assert from "node:assert/strict";
import { validateProductionConfig, assertSafeProductionConfig, type StartupEnv } from "../config/validate.js";

// Builds a StartupEnv with optional keys truly absent (exactOptionalPropertyTypes).
function env(overrides: Partial<Record<keyof StartupEnv, string | undefined>> = {}): StartupEnv {
  const base: Record<string, string | undefined> = {
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://x",
    CORS_ALLOWED_ORIGINS: "https://app.opalline.in",
    SHOPIFY_WEBHOOK_SECRET: "shpss_real_secret_1",
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base as unknown as StartupEnv;
}

const PROD = env();

test("config: a fully configured production environment validates cleanly", () => {
  const result = validateProductionConfig(PROD);
  assert.equal(result.ok, true);
  assert.deepEqual(result.missing, []);
});

test("config: production fails fast when DATABASE_URL is missing", () => {
  const result = validateProductionConfig(env({ DATABASE_URL: undefined }));
  assert.equal(result.ok, false);
  assert.ok(result.missing.some((name) => name.includes("DATABASE_URL")));
  assert.throws(() => assertSafeProductionConfig(env({ DATABASE_URL: undefined })), /DATABASE_URL/);
});

test("config: production fails fast when DATABASE_URL is not a postgres connection string", () => {
  for (const bad of ["mysql://user:pass@host/db", "mongodb+srv://user@host/db", "http://localhost:5432/db", "jdbc:postgresql://host/db"]) {
    const result = validateProductionConfig(env({ DATABASE_URL: bad }));
    assert.equal(result.ok, false, `DATABASE_URL=${bad} must fail`);
    assert.ok(result.missing.some((name) => name.includes("DATABASE_URL")));
  }
  // Both canonical postgres schemes are accepted.
  for (const good of ["postgres://user:pass@host/db", "postgresql://user:pass@host:5432/db"]) {
    const result = validateProductionConfig(env({ DATABASE_URL: good }));
    assert.equal(result.ok, true, `DATABASE_URL=${good} must pass`);
  }
});

test("config: non-TLS or malformed PUBLIC_API_URL is a startup warning (not fatal)", () => {
  // Not fatal — the API runs fine without a public URL; only webhook
  // registration is affected, so it must be a warning, not a missing var.
  for (const bad of ["http://billing.opalline.in", "localhost:4000", "not-a-url"]) {
    const result = validateProductionConfig(env({ PUBLIC_API_URL: bad }));
    assert.equal(result.ok, true, `PUBLIC_API_URL=${bad} must not be fatal`);
    assert.ok(result.warnings.some((warning) => warning.includes("PUBLIC_API_URL")), `PUBLIC_API_URL=${bad} must warn`);
  }
  const good = validateProductionConfig(env({ PUBLIC_API_URL: "https://billing.opalline.in" }));
  assert.ok(!good.warnings.some((warning) => warning.includes("PUBLIC_API_URL")), "valid https PUBLIC_API_URL must not warn");
});

test("config: production fails fast when CORS_ALLOWED_ORIGINS is missing", () => {
  const result = validateProductionConfig(env({ CORS_ALLOWED_ORIGINS: undefined }));
  assert.equal(result.ok, false);
  assert.ok(result.missing.some((name) => name.includes("CORS_ALLOWED_ORIGINS")));
});

test("config: production fails fast when NODE_ENV is unset or not production", () => {
  for (const value of [undefined, "development", ""]) {
    const result = validateProductionConfig(env({ NODE_ENV: value }));
    assert.equal(result.ok, false, `NODE_ENV=${value} must fail`);
    assert.ok(result.missing.some((name) => name.includes("NODE_ENV")));
  }
});

test("config: DEV_AUTH_BYPASS in production fails fast", () => {
  const result = validateProductionConfig(env({ DEV_AUTH_BYPASS: "true" }));
  assert.equal(result.ok, false);
  assert.ok(result.missing.some((name) => name.includes("DEV_AUTH_BYPASS")));
});

test("config: placeholder bootstrap passwords in production fail fast", () => {
  const withPlaceholder = validateProductionConfig(env({ BOOTSTRAP_ADMIN_PASSWORD: "replace-with-a-long-random-password" }));
  assert.equal(withPlaceholder.ok, false);
  const withShort = validateProductionConfig(env({ BOOTSTRAP_MASTER_PASSWORD: "abc" }));
  assert.equal(withShort.ok, false);
});

test("config: strong bootstrap passwords are acceptable in an otherwise-valid production env", () => {
  const strong = validateProductionConfig(env({ BOOTSTRAP_ADMIN_PASSWORD: "kV#9pQ2!xL7w$nR4mZ8cT1vB5" }));
  assert.equal(strong.ok, true);
});

test("config: missing Shopify webhook secret is flagged as a warning (not fatal)", () => {
  const result = validateProductionConfig(env({ SHOPIFY_ADMIN_ACCESS_TOKEN: "shpat_x", SHOPIFY_STORE_DOMAIN: "x.myshopify.com", SHOPIFY_WEBHOOK_SECRET: undefined }));
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((warning) => warning.includes("SHOPIFY_WEBHOOK_SECRET")));
});

test("config: error messages identify variable names but never secret values", () => {
  const secret = "leakme!"; // short enough to be flagged as unsafe
  try {
    assertSafeProductionConfig(env({ BOOTSTRAP_ADMIN_PASSWORD: secret, CORS_ALLOWED_ORIGINS: undefined }));
    assert.fail("should have thrown");
  } catch (error) {
    const message = (error as Error).message;
    assert.ok(message.includes("BOOTSTRAP_ADMIN_PASSWORD"));
    assert.ok(!message.includes(secret), "the secret value must never appear in the error");
  }
});
