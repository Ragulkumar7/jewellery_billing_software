import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const catalogSource = readFileSync(join(import.meta.dirname, 'catalog.ts'), 'utf-8');
const shopifySource = readFileSync(join(import.meta.dirname, 'shopify.ts'), 'utf-8');
const returnsSource = readFileSync(join(import.meta.dirname, 'returns.ts'), 'utf-8');
const migration023 = readFileSync(join(import.meta.dirname, '../../../../infra/postgres/migrations/023_shopify_product_media.sql'), 'utf-8');
const migration024 = readFileSync(join(import.meta.dirname, '../../../../infra/postgres/migrations/024_make_product_media_position_deferrable.sql'), 'utf-8');
const migration025 = readFileSync(join(import.meta.dirname, '../../../../infra/postgres/migrations/025_batch1_hardening.sql'), 'utf-8');

// ---------------------------------------------------------------------------
// S1 RBAC scope guards — each product/collection route carries a scope
// ---------------------------------------------------------------------------
test('S1 guard: products routes require inventory.product scopes', () => {
  assert.match(catalogSource, /catalogRouter\.get\("\/api\/products", authenticate, requireScope\("inventory\.product\.view"\)/);
  assert.match(catalogSource, /catalogRouter\.post\("\/api\/products", authenticate, requireScope\("inventory\.product\.create"\)/);
  assert.match(catalogSource, /catalogRouter\.put\("\/api\/products\/:id", authenticate, requireScope\("inventory\.product\.edit"\)/);
  assert.match(catalogSource, /catalogRouter\.delete\("\/api\/products\/:id", authenticate, requireScope\("inventory\.product\.archive"\)/);
});

test('S1 guard: collection routes require view/edit scopes', () => {
  assert.match(catalogSource, /catalogRouter\.get\("\/api\/collections", authenticate, requireScope\("inventory\.product\.view"\)/);
  assert.match(catalogSource, /catalogRouter\.post\("\/api\/collections", authenticate, requireScope\("inventory\.product\.edit"\)/);
  assert.match(catalogSource, /catalogRouter\.put\("\/api\/collections\/:id", authenticate, requireScope\("inventory\.product\.edit"\)/);
  assert.match(catalogSource, /catalogRouter\.delete\("\/api\/collections\/:id", authenticate, requireScope\("inventory\.product\.edit"\)/);
});

test('S1 guard: product-collection membership routes are protected', () => {
  assert.match(catalogSource, /catalogRouter\.get\("\/api\/products\/:id\/collections", authenticate, requireScope\("inventory\.product\.view"\)/);
  assert.match(catalogSource, /catalogRouter\.put\("\/api\/products\/:id\/collections", authenticate, requireScope\("inventory\.product\.edit"\)/);
});

// ---------------------------------------------------------------------------
// Unique-value handling — a conflict returns 409 naming the field that actually
// collided; create auto-generates a slug when the caller did not supply one.
// ---------------------------------------------------------------------------
test('S1 guard: a conflicting handle must return a clear 409, never a silent rewrite', () => {
  assert.match(catalogSource, /res\.status\(409\)\.json\(\{ success: false, message: `A product with this \$\{field\} already exists` \}\)/);
  // The reported field is derived from the violated constraint, so a duplicate
  // barcode or SKU is never misreported to the user as a duplicate handle.
  assert.match(catalogSource, /constraint\.includes\("barcode"\) \? "barcode" : constraint\.includes\("sku"\) \? "SKU" : "handle"/);
  // Auto-slug with a numeric suffix when the name-based candidate collides.
  assert.match(catalogSource, /for \(let i = 2; existing\.has\(candidate\); i\+\+\) candidate = `\$\{slugifyHandle\(p\.name\)\}-\$\{i\}`/);
});

test('S1 guard: handle uniqueness persists via the 23505 unique violation path', () => {
  assert.match(catalogSource, /code === "23505"/);
});

// ---------------------------------------------------------------------------
// Collections membership — PUT must replace membership transactionally
// ---------------------------------------------------------------------------
test('S1 guard: PUT /products/:id/collections replaces membership in a transaction', () => {
  const putBlock = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/collections"'),
    catalogSource.indexOf('catalogRouter.get("/api/products/:id/movements"'),
  );
  assert.ok(putBlock.length > 0, 'membership replace route should exist');
  assert.match(putBlock, /client\.query\("begin"\)/);
  assert.match(putBlock, /delete from product_collection_items where product_id = \$1/);
  assert.match(putBlock, /insert into product_collection_items \(product_id, collection_id\) values \(\$1, \$2\)/);
  assert.match(putBlock, /"Invalid collection id\(s\)"/);
  // Unknown collection ids must abort before any write.
  assert.match(putBlock, /\(valid as \{ id: string \}\[\]\)\.length !== collectionIds\.length/);
});

// ---------------------------------------------------------------------------
// S1 fields — create/update schemas must accept the new storefront fields and
// normalize tags before persisting.
// ---------------------------------------------------------------------------
test('S1 guard: product schema parses description, compare_at_price, vendor, product_type, handle, tags', () => {
  assert.match(catalogSource, /description: z\.string\(\)\.trim\(\)\.max\(5000\)\.default\(""\)/);
  assert.match(catalogSource, /compare_at_price: z\.number\(\)\.positive\(\)\.nullable\(\)\.optional\(\)/);
  assert.match(catalogSource, /vendor: z\.string\(\)\.trim\(\)\.max\(200\)\.nullable\(\)\.optional\(\)/);
  assert.match(catalogSource, /product_type: z\.string\(\)\.trim\(\)\.max\(200\)\.nullable\(\)\.optional\(\)/);
  assert.match(catalogSource, /handle: z\.string\(\)\.trim\(\)\.regex\(HANDLE_REGEX/);
  assert.match(catalogSource, /tags: z\.array\(z\.string\(\)\.trim\(\)\.max\(100\)\)\.max\(100\)\.optional\(\)/);
});

test('S1 guard: PUT normalizes tags via normalizeTags before persisting', () => {
  assert.match(catalogSource, /parsed\.data\.tags !== undefined\) parsed\.data\.tags = normalizeTags\(parsed\.data\.tags\)/);
});

test('S1 guard: GET /api/products exposes compare_at_price as float', () => {
  assert.match(catalogSource, /p\.compare_at_price::float8 as compare_at_price/);
});

test('B8 guard: GET /api/products keeps an unbounded default but caps an explicit ?limit at 1000', () => {
  const listBlock = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.get("/api/products"'),
    catalogSource.indexOf('catalogRouter.post("/api/products"'),
  );
  assert.match(listBlock, /rawLimit === undefined \? null : Math\.min\(1000, Math\.max\(1, Number\(rawLimit\) \|\| 1000\)\)/);
  assert.match(listBlock, /\$\{limit === null \? "" : "limit \$1"\}/);
  assert.match(listBlock, /limit === null \? \[\] : \[limit\]/);
});

// ---------------------------------------------------------------------------
// S2.3 guard: position uniqueness must be DEFERRABLE so the single-statement
// reorder swap cannot 23505 on a real PostgreSQL server. The in-memory mocks
// enforce no constraints, so this invariant is guarded at the migration source.
// ---------------------------------------------------------------------------
test('S2.3 guard: UNIQUE(product_id, position) is deferrable via migration 024', () => {
  assert.match(migration023, /CONSTRAINT uq_product_media_position UNIQUE \(product_id, position\)/);
  assert.match(migration024, /ALTER TABLE product_media DROP CONSTRAINT uq_product_media_position/);
  assert.match(migration024, /ADD CONSTRAINT uq_product_media_position/);
  assert.match(migration024, /DEFERRABLE INITIALLY DEFERRED/);
});

test('S2.7 guard: list joins position-0 thumb_url in a single pass (no N+1 per row)', () => {
  assert.match(catalogSource, /left join product_media pm on pm\.product_id = p\.id and pm\.position = 0/);
  assert.match(catalogSource, /pm\.thumb_url as thumb_url/);
});

test('S2.8 guard: reconciliation flags media count drift as erp_to_shopify', () => {
  const reconcile = shopifySource.slice(shopifySource.indexOf('async function reconcileProducts'));
  assert.match(reconcile, /mediaCounts\.get\(row\.id\) \?\? 0/);
  assert.match(reconcile, /match\.media\.length/);
  assert.match(reconcile, /ourMediaCount !== shopifyMediaCount/);
  assert.match(reconcile, /direction: 'erp_to_shopify', category: 'media'/);
});

test('S2.8 guard: external Shopify media edits surface as shopify_to_erp Info flags', () => {
  const reconcile = shopifySource.slice(shopifySource.indexOf('async function reconcileProducts'));
  assert.match(reconcile, /direction: 'shopify_to_erp', category: 'media'/);
  assert.match(reconcile, /remoteIds\.some\(\(id\) => !localIds\.includes\(id\)\)/);
});

test('S2.8 guard: reconciliation repairs image_url from position-0 media', () => {
  const reconcile = shopifySource.slice(shopifySource.indexOf('async function reconcileProducts'));
  assert.match(reconcile, /set image_url = \(select src from product_media where product_id = p\.id and position = 0\)/);
  assert.match(reconcile, /imageUrlRepairs/);
});

// ---------------------------------------------------------------------------
// Shopify sync — syncCollections must exist, create-by-handle idempotency is
// in place, and the collections scope routes to it.
// ---------------------------------------------------------------------------
test('S1 guard: syncEverything reconciles collections first', () => {
  assert.match(shopifySource, /collections: await syncCollections\(/);
  assert.match(shopifySource, /async function syncEverything/);
});

test('S1 guard: syncCollections is create-by-handle idempotent and links existing remotes', () => {
  assert.match(shopifySource, /fetchAllPages<ShopifyCollection>/);
  assert.match(shopifySource, /collectionCreateMutation/);
  // Reuse an existing remote collection with the same handle instead of duplicating it.
  assert.match(shopifySource, /existingRemote\)/);
  assert.match(shopifySource, /update product_collections set shopify_collection_id = \$1 where id = \$2/);
});

test('S1 guard: "collections" is a valid sync scope on POST /api/shopify/sync/:scope', () => {
  assert.match(shopifySource, /['"]collections['"]/);
  assert.match(shopifySource, /scope === ['"]collections['"]/);
});

// ---------------------------------------------------------------------------
// S1 guard: no duplicate product router is created (single catalog API).
// ---------------------------------------------------------------------------
test('S1 guard: exactly one product/catalog router exists', () => {
  const matches = catalogSource.match(/const \w*Router[:=]?/g) ?? [];
  assert.ok(matches.length >= 1);
  // Only the declared exports are routers in this file; the S1 contract forbids
  // a second product router being mounted elsewhere.
  assert.equal((catalogSource.match(/export const catalogRouter/g) ?? []).length, 1);
});

// ---------------------------------------------------------------------------
// Batch 1 Part F: the business allows exactly one purity (92.5) and one GST
// rate (3%). The API schema must reject anything else, and migration 025 must
// add DB-level CHECK constraints (NOT VALID) as a last line of defense.
// ---------------------------------------------------------------------------
test('B1 guard: productSchema refines purity to exactly 92.5', () => {
  assert.match(catalogSource, /purity: z\.string\(\)\.trim\(\)\.min\(1\)\.default\("92\.5"\)\.refine\(\(v\) => v === "92\.5"/);
  assert.match(catalogSource, /Purity must be 92\.5 \(Sterling Silver\)/);
});

test('B1 guard: productSchema refines gst_rate to exactly 3', () => {
  assert.match(catalogSource, /gst_rate: z\.number\(\)\.nonnegative\(\)\.default\(3\)\.refine\(\(v\) => v === 3/);
  assert.match(catalogSource, /GST rate must be 3%/);
});

test('B1 guard: migration 025 adds NOT VALID purity/GST CHECK constraints', () => {
  assert.match(migration025, /ALTER TABLE products ADD CONSTRAINT products_purity_strict CHECK \(purity = '92\.5'\) NOT VALID/);
  assert.match(migration025, /ALTER TABLE products ADD CONSTRAINT products_gst_rate_strict CHECK \(gst_rate = 3\) NOT VALID/);
});

// ---------------------------------------------------------------------------
// Batch 1 Part H: product create/update must be audited via activity_logs.
// ---------------------------------------------------------------------------
test('B1 guard: product create writes a Created Product audit entry', () => {
  assert.match(catalogSource, /'Inventory', 'Created Product', 'Products'/);
});

test('B1 guard: product update writes an Updated Product audit entry', () => {
  assert.match(catalogSource, /'Inventory', 'Updated Product', 'Products'/);
  assert.match(catalogSource, /JSON\.stringify\(Object\.fromEntries\(entries\)\)/);
});

// ---------------------------------------------------------------------------
// Batch 1 Part G: customer-less Shopify orders are skipped + flagged, never
// auto-created under a fabricated walk-in customer (convert requires a real
// customer, so a null-customer draft would be stranded).
// ---------------------------------------------------------------------------
test('B1 guard: getOrCreateWalkInCustomer is gone from shopify.ts', () => {
  assert.ok(
    !shopifySource.includes('getOrCreateWalkInCustomer'),
    'The walk-in customer fabricator must not exist anymore',
  );
});

test('B1 guard: customer-less orders are skipped and flagged, not drafted', () => {
  assert.match(shopifySource, /operation: 'order_customer_unavailable'/);
  assert.match(shopifySource, /return \{ created: false, reason: 'customer_unavailable' \}/);
  assert.match(shopifySource, /never fabricate a walk-in customer either/);
});

test('B1 guard: held_bills.customer_name default is dropped in migration 025', () => {
  assert.match(migration025, /ALTER TABLE held_bills ALTER COLUMN customer_name DROP DEFAULT/);
  assert.match(migration025, /ALTER TABLE held_bills ALTER COLUMN customer_name DROP NOT NULL/);
});

test('B8 guard: GET /api/sales/held-bills clamps ?limit at 500 with default 200', () => {
  const heldBillsBlock = returnsSource.slice(
    returnsSource.indexOf('get("/api/sales/held-bills"'),
    returnsSource.indexOf('post("/api/sales/held-bills"'),
  );
  assert.match(heldBillsBlock, /Math\.min\(500, Math\.max\(1, Number\(req\.query\.limit \|\| 200\)\)\)/);
  assert.match(heldBillsBlock, /params\.push\(limit\)/);
  assert.match(heldBillsBlock, /limit \$\$\{params\.length\}/);
  assert.match(heldBillsBlock, /hb\.status = \$\$\{params\.length - 1\}/);
});

// ---------------------------------------------------------------------------
// Batch 16: the header date range reaches SQL validated (400 on malformed or
// inverted ranges instead of a PG cast 500) and invoice_date serialises as
// plain YYYY-MM-DD so the UI never sees a timezone-shifted ISO datetime.
// ---------------------------------------------------------------------------
function invoicesRouteBlock(): string {
  const start = catalogSource.indexOf('catalogRouter.get("/api/invoices"');
  assert.ok(start >= 0, 'the invoices list route should exist');
  const block = catalogSource.slice(start, catalogSource.indexOf('catalogRouter.', start + 1));
  assert.ok(block.length > 0, 'the invoices list route block should be non-empty');
  return block;
}

test('B16 guard: GET /api/invoices validates from/to and rejects inverted ranges with 400', () => {
  const block = invoicesRouteBlock();
  assert.match(block, /isValidDateParam\(from\)/);
  assert.match(block, /isValidDateParam\(to\)/);
  assert.match(block, /from > to/);
  assert.match(block, /res\.status\(400\)\.json\(\{ success: false/);
});

test('B16 guard: GET /api/invoices keeps parameterised range conditions and YYYY-MM-DD wire format', () => {
  const block = invoicesRouteBlock();
  assert.match(block, /i\.invoice_date >= \$\$\{params\.length\}/);
  assert.match(block, /i\.invoice_date <= \$\$\{params\.length\}/);
  assert.match(block, /to_char\(i\.invoice_date,'YYYY-MM-DD'\) as invoice_date/);
});