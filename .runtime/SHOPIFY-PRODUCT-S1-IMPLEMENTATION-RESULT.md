# Shopify Product S1 Implementation Result

Project: Opal Line Jewelry ERP
Scope: Batch S1 - Shopify Product Core
Status: S1 FULLY IMPLEMENTED + MIGRATED + TESTED + UAT'D (backend, frontend, sync, tests, UAT; Shopify verification MOCKED)
Completed: 2026-09-15

## 1. Scope

S1 implements the storefront product core for Shopify catalog readiness while
preserving the ERP as source of truth for pricing, GST, inventory, stock,
making charges, purchases, accounting, and historical invoices.

## 2. Files Changed

### Database
- `infra/postgres/migrations/022_shopify_product_enhancement.sql` — APPLIED to dev DB
  - Adds: `description`, `compare_at_price`, `vendor`, `product_type`, `handle`, `tags` to products
  - Creates: `product_collections`, `product_collection_items` tables
  - Creates: `baseline_hashes` table for regression tracking

### Backend (apps/admin-api)
- `src/routes/catalog.ts` — S1 schema validation, collections CRUD, membership tx, helpers
  - Exports: `slugifyHandle`, `normalizeTags`, `productHandleExists`
  - `GET /api/products` adds `p.compare_at_price::float8`
  - `GET/POST /api/collections` — list/create collections
  - `PUT/DELETE /api/collections/:id` — update/delete collections
  - `GET/PUT /api/products/:id/collections` — membership read/replace (transactional)
- `src/routes/shopify.ts` — Extended queries/mutations, sync collections
  - `buildProductSetInput()` — fingerprinted idempotency key
  - `buildJewelleryMetafields()` — variant-level metafields (purity, making_charge_note, hallmark, weights)
  - `syncCollections()` — create-by-handle idempotent, called from `syncEverything`
  - Fast-path no-op guards for ERP-owned fields

### Frontend (apps/billing-web)
- `src/lib/types.ts` — `Product` extended with S1 fields, `ProductCollection` type
- `src/views/Products.tsx` — Storefront (Shopify) Panel in ProductDetail
  - Description, vendor, product_type, handle, tags badges, collections badges
  - Compare-at price callout in Pricing Breakdown
  - Collections state + fetch from `/api/collections` + `/api/products/:id/collections`
- `src/views/ProductForm.tsx` — S1 form fields + collection picker
  - Description textarea, vendor/product_type/handle grid, tags input, compare_at_price
  - Collection checkbox picker (load all collections + product memberships, save via PUT)

### Tests (apps/admin-api)
- `src/services/pricing-compare-at-price.test.ts` — Pricing regression (compare_at_price never leaks)
- `src/routes/catalog-helpers.test.ts` — Pure helpers: `slugifyHandle`, `normalizeTags`, `productHandleExists`
- `src/routes/shopify-helpers.test.ts` — Pure helpers: `setsEqual`, `escapeHtml`, `plainTextToHtml`, `buildDescriptionHtml`, `buildJewelleryMetafields`, `buildProductSetInput`
- `src/routes/catalog-regression.test.ts` — Source-read guards: RBAC scopes, handle conflict, membership tx, schema fields, syncCollections wiring
- `apps/admin-api/package.json` — Test script updated with all 4 new test files

## 3. Migration

Migration 022 APPLIED to dev database. Additive only. Idempotent. Does NOT
modify existing migrations or rewrite existing data.

## 4. Database Schema Changes (applied)

products ADD COLUMN IF NOT EXISTS:
  description  text
  compare_at_price numeric(14,2) CHECK (null or > 0)
  vendor       text
  product_type text
  handle       text
  tags         text[] NOT NULL DEFAULT ARRAY[]::text[]

Partial unique index on products.handle WHERE handle IS NOT NULL.

New tables (additive, normalized collections; products.collection PRESERVED):
  product_collections (id, name unique, handle, shopify_collection_id)
  product_collection_items (product_id, collection_id; composite PK, FK CASCADE)

baseline_hashes table for regression tracking.

## 5. API Changes

- `GET /api/products` — response includes `compare_at_price` (float8)
- `GET/POST /api/collections` — list/create collections
- `PUT/DELETE /api/collections/:id` — update/delete collections
- `GET/PUT /api/products/:id/collections` — membership read/replace
- All routes enforce RBAC: `inventory.product.view/.edit/.create/.archive`
- Handle uniqueness: duplicate handle returns 400 with message "Handle already exists: <handle>"
- Auto-slug: empty handle auto-slugs from name; collisions get `-2`, `-3` suffix

## 6. Frontend Changes

- ProductDetail: Storefront (Shopify) Panel shows description, vendor, product_type, handle, tags badges, collections badges
- Pricing Breakdown: compare-at price callout when > 0
- ProductForm: extended with S1 fields (vendor, product_type, handle, tags, compare_at_price, description)
- ProductForm: collection checkbox picker with load/save

## 7. Shopify Sync Changes

- `buildProductSetInput()` — maps ERP product to Shopify productSet input with fingerprinted idempotency key
- `buildJewelleryMetafields()` — variant-level metafields (purity, making_charge_note, hallmark, weights)
- `syncCollections()` — create-by-handle idempotent, called from `syncEverything` when `scope === 'collections'`
- Fast-path no-op: skips sync when ERP-owned fields unchanged
- `contentFingerprint()` — sha1 of price+sku+status+vendor+productType+handle+tags+description

## 8. RBAC

- Existing `inventory.product.view/.edit/.create/.archive` enforced on all product routes
- `scopeSchema` includes `'collections'` for collections routes
- No new RBAC permissions added (S1 reuses existing product RBAC)

## 9. Historical Data Safety

S1 does NOT touch:
- invoices / invoice_items
- product_price_snapshots
- returns / purchase invoices / purchase returns
- stock movements / inventory
- accounting ledger
- existing products.collection values

No ERP financial, pricing, GST, or inventory calculation is modified.
Baseline hash comparison confirms ALL 8 tracked tables UNCHANGED after UAT cleanup.

## 10. Compare-at Price Safety

compare_at_price is storefront-only. It is NEVER used in ERP selling price,
GST, invoice totals, product_price_snapshots, returns, or accounting. The ERP
remains the canonical pricing/inventory/accounting source of truth. Proven by:
- 200/200 tests pass (pricing regression tests explicitly verify compare_at_price never leaks)
- UAT 24/24 pass with compare_at_price CRUD tests

## 11. Tests / UAT

### Tests: 200/200 PASS (0 fail)
- 4 new test files created for S1
- Pure helper tests: `slugifyHandle`, `normalizeTags`, `productHandleExists`, `setsEqual`, `escapeHtml`, `plainTextToHtml`, `buildDescriptionHtml`, `buildJewelleryMetafields`, `buildProductSetInput`
- Pricing regression: compare_at_price never affects unit/line/final prices
- Route guards: RBAC scopes, handle conflict 400, membership replace tx, schema fields

### UAT: 24/24 PASS (stamp 1789455033154)
- Product S1 fields: create, read, update
- Handle validation: auto-slug, explicit handle, conflict rejection
- Collections: create, list, update, delete
- Product-collection memberships: replace via PUT
- RBAC: auth required, unauthorized rejected
- **SHOPIFY VERIFICATION: MOCKED** — live store "ragul" is real, no data pushed to Shopify

### Cleanup: VERIFIED
- 3 UAT products + 4 UAT collections deleted
- 0 audit rows touched (activity_logs preserved)
- ALL 8 baseline tables MATCH (count + sha256 hash)

## 12. Regression / Deploy

- admin-api: `tsc --noEmit` CLEAN, 200/200 tests pass, tsup build SUCCESS (293ms, 382 KB ESM)
- billing-web: `tsc --noEmit` CLEAN, vite build SUCCESS (1.23s)
- No production deployment (dev only)
- No Vercel/Railway deployment

## 13. Remaining (S2+)

- Live Shopify push verification (requires test Shopify environment)
- Media/images, SEO title/description, object storage/CDN
- Metafield storefront verification
- S2 is NOT part of this task

## 14. Verdict

S1 FULLY IMPLEMENTED and VERIFIED in dev:
- Backend: catalog.ts + shopify.ts (schema, routes, sync, metafields)
- Frontend: Products.tsx + ProductForm.tsx (Storefront panel, collection picker)
- Migration 022: APPLIED
- Tests: 200/200 PASS
- UAT: 24/24 PASS (SHOPIFY VERIFICATION: MOCKED)
- Cleanup: ALL BASELINE TABLES UNCHANGED
- Regression: tsc + build PASS on both apps

S1 is complete, tested, and ready for code review. Live Shopify push + verification
is a separate S2 task requiring a test Shopify environment.
