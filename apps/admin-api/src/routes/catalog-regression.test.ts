import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const catalogSource = readFileSync(join(import.meta.dirname, 'catalog.ts'), 'utf-8');
const shopifySource = readFileSync(join(import.meta.dirname, 'shopify.ts'), 'utf-8');
const migration023 = readFileSync(join(import.meta.dirname, '../../../../infra/postgres/migrations/023_shopify_product_media.sql'), 'utf-8');
const migration024 = readFileSync(join(import.meta.dirname, '../../../../infra/postgres/migrations/024_make_product_media_position_deferrable.sql'), 'utf-8');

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
// Handle handling — conflict returns 400 with a clear message; create
// auto-generates a slug when the caller did not supply one.
// ---------------------------------------------------------------------------
test('S1 guard: a conflicting handle must return a clear 400, never a silent rewrite', () => {
  assert.match(catalogSource, /"Handle already exists: /);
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