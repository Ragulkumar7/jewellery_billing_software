import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const shopifySource = readFileSync(join(import.meta.dirname, "shopify.ts"), "utf-8");

// ---------------------------------------------------------------------------
// Batch 8 § (sync N+1 batching) regressions.
// Shopify is an external service — the route module cannot be imported in the
// test runner without a live pool, so the established source-regression pattern
// (see shopify-reliability.test.ts) locks the batching contracts in place.
// ---------------------------------------------------------------------------

test("B8 regression: import pass batches the per-variant linkage lookup per product", () => {
  const importPass = shopifySource.slice(shopifySource.indexOf("export async function syncProducts"), shopifySource.indexOf("// Price/inventory push pass"));
  assert.match(
    importPass,
    /shopify_variant_id = any\(\$2::text\[\]\)/,
    "the linked-product lookup must match all of the product's variant ids in one query",
  );
  assert.match(
    importPass,
    /lower\(sku\) = any\(\$1::text\[\]\)/,
    "the bySku fallback must resolve all unmatched variants in one query, not per variant",
  );
  assert.match(
    importPass,
    /order by case when sku like 'SHOPIFY-%' then 1 else 0 end, created_at/,
    "the canonical-first ordering that picks the linked row must be preserved",
  );
});

test("B8 regression: push pass resolves location and collection ids once per run", () => {
  const pushPass = shopifySource.slice(shopifySource.indexOf("// Price/inventory push pass"));
  assert.match(
    pushPass,
    /resolveShopifyLocation\(client\)/,
    "the push pass must resolve the Shopify location a single time",
  );
  assert.match(
    pushPass,
    /pci\.product_id = any\(\$1::uuid\[\]\)/,
    "collection ids for every local product must be fetched in one query",
  );
  assert.match(
    pushLocalProductSource(),
    /collectionIds\?: Map<string, string\[\]>/,
    "pushLocalProduct must accept the precomputed collection id map",
  );
  assert.match(
    pushLocalProductSource(),
    /locationId\?: string \| null/,
    "pushLocalProduct must accept the precomputed location id",
  );
});

test("B8 regression: order draft import resolves all line-item SKUs in one query", () => {
  const importFn = shopifySource.slice(shopifySource.indexOf("async function importShopifyOrderAsDraft"), shopifySource.indexOf("async function syncOrders"));
  assert.match(
    importFn,
    /lower\(sku\) = any\(\$1::text\[\]\)/,
    "the draft import must batch line-item product lookups into a single query per order",
  );
  assert.match(importFn, /skuToProduct\.get\(sku\.toLowerCase\(\)\)/, "line items must resolve against the batched SKU map");
});

test("B8 regression: sync logs record run start and completion timestamps", () => {
  assert.match(
    shopifySource,
    /insert into sync_logs \(sync_type, entity_id, entity_name, shopify_id, status, error_message, attempts, synced_at, direction, operation, shopify_product_id, shopify_variant_id, shopify_inventory_item_id, started_at, completed_at\)/,
    "insertLog must persist the started_at and completed_at columns",
  );
  assert.match(
    shopifySource,
    /operation: 'reconcile_products', startedAt: runStartedAt, completedAt: new Date\(\)\.toISOString\(\)/,
    "the product reconciliation row must carry the run's start and completion timestamps",
  );
  assert.match(
    shopifySource,
    /operation: 'reconcile_inventory', startedAt: runStartedAt, completedAt: new Date\(\)\.toISOString\(\)/,
    "the inventory reconciliation row must carry the run's start and completion timestamps",
  );
  assert.match(
    shopifySource,
    /operation: 'import_orders', startedAt: runStartedAt, completedAt: new Date\(\)\.toISOString\(\)/,
    "the order import reconciliation row must carry the run's start and completion timestamps",
  );
});

function pushLocalProductSource(): string {
  return shopifySource.slice(shopifySource.indexOf("async function pushLocalProduct"), shopifySource.indexOf("export async function syncProducts"));
}