import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const shopifySource = readFileSync(join(import.meta.dirname, "shopify.ts"), "utf-8");

// ---------------------------------------------------------------------------
// Batch 6 §8 (webhook ACK honesty) + §10 (order draft atomicity) regressions.
// Shopify is an external service — the route module cannot be imported in the
// test runner without a live pool, so the established source-regression pattern
// (see accounts-regression.test.ts) locks the behavioral contracts in place.
// ---------------------------------------------------------------------------

test("B6 regression: webhook dispatcher never 2xx-ACKs when the DB is unconfigured", () => {
  // The dispatcher must fail with 503 (via next(HttpError)) BEFORE dispatching
  // to any handler — a bare `if (!pool) return` would ACK a webhook that was
  // never applied, telling Shopify to stop retrying.
  const webhookFn = shopifySource.slice(shopifySource.indexOf("async function handleWebhook"), shopifySource.indexOf("webhookRouter.post"));
  assert.match(
    webhookFn,
    /if \(!pool\) return next\(new HttpError\(503, 'DATABASE_URL is not configured'\)\);/,
    "handleWebhook must reject with a 503 (not ACK) when the DB is unconfigured",
  );
});

test("B6 regression: order webhook without an id is flagged, never silently ACKed", () => {
  const orderWebhookFn = shopifySource.slice(shopifySource.indexOf("async function handleOrderWebhook"), shopifySource.indexOf("async function handleWebhook"));
  assert.match(
    orderWebhookFn,
    /operation: 'order_unlinked'/,
    "an order webhook with no id must be recorded as a flagged log like the customer/inventory handlers",
  );
});

test("B6 regression: order draft import creates the order and items atomically", () => {
  const importFn = shopifySource.slice(shopifySource.indexOf("async function importShopifyOrderAsDraft"), shopifySource.indexOf("async function syncOrders"));
  assert.match(importFn, /pool\.connect\(\)/, "the import must run on a dedicated pooled client");
  assert.match(importFn, /query\('begin'\)/, "the import must open a transaction");
  assert.match(importFn, /insert into sales_orders/, "the draft order insert stays inside the transaction block");
  assert.match(importFn, /insert into sales_order_items/, "line item inserts stay inside the transaction block");
  assert.match(importFn, /query\('commit'\)/, "the import must commit after all items are inserted");
  assert.match(importFn, /query\('rollback'\)\.catch/, "a failed item insert must roll the whole draft back");
});

test("B6 regression: Shopify + Razorpay clients carry the env-configurable timeout", () => {
  assert.match(
    shopifySource,
    /SHOPIFY_REQUEST_TIMEOUT_MS \? \{ timeoutMs: env\.SHOPIFY_REQUEST_TIMEOUT_MS \} : \{\}/,
    "shopifyConfig() must forward the env timeout to the Shopify client",
  );
});