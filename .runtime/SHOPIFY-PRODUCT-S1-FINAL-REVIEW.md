# Shopify Product Core (Batch S1) — Independent Final Code + Runtime Review

**Review Date:** 2026-09-15
**Reviewer:** Sisyphus (Independent)
**Scope:** All S1 code changes + database state + test verification + build verification
**Verdict:** ⚠️ **READY AFTER FIXES** (1 HIGH fix required before live Shopify push)

---

## Summary

| Area | Status | Notes |
|------|--------|-------|
| 1. Migration correctness | ✅ PASS | Additive-only, idempotent, safe |
| 2. Backend correctness (catalog.ts) | ✅ PASS | All CRUD paths verified, parameterized queries |
| 3. Pricing/accounting safety | ✅ PASS | compare_at_price ZERO references in pricing.ts |
| 4. Database/migration safety | ✅ PASS | No data loss, all parameterized |
| 5. Shopify sync integrity | ⚠️ WARN | Missing `identifier` in productSet mutation |
| 6. Frontend correctness | ✅ PASS | All fields load/save, collection picker works |
| 7. Security | ✅ PASS | No SQL injection, XSS, IDOR, or credential leaks |
| 8. Tests | ✅ PASS | 200/200 pass independently |
| 9. Type definitions | ✅ PASS | Product + ProductCollection types complete |
| 10. Scope control | ✅ PASS | pricing.ts unchanged, no S2 features leaked |
| 11. Migration cleanup | ✅ PASS | UAT data cleaned, baseline hashes verified |

---

## Area 1: Migration Correctness ✅ PASS

**File:** `infra/postgres/migrations/022_shopify_product_enhancement.sql` (73 lines)

- **Additive-only:** All 6 new columns on `products` are nullable or have defaults — no rewrite of existing rows
- **CHECK constraint:** `compare_at_price IS NULL OR compare_at_price > 0` — correct, prevents 0/negative
- **Handle index:** `CREATE UNIQUE INDEX IF NOT EXISTS idx_products_handle_unique ON products (handle) WHERE handle IS NOT NULL` — partial unique, correct
- **Normalized collections:** `product_collections` (name unique) + `product_collection_items` (composite PK, 2 FKs with CASCADE) — correct schema
- **Backfill idempotent:** `ON CONFLICT (name) DO NOTHING` + `ON CONFLICT (product_id, collection_id) DO NOTHING` — safe to re-run
- **Preserves `products.collection`:** Existing free-text column untouched, new normalized model is supplementary

**No issues found.**

---

## Area 2: Backend Correctness (catalog.ts) ✅ PASS

**File:** `apps/admin-api/src/routes/catalog.ts` (393 lines)

### Product Create (POST /api/products)
- Zod schema validates all S1 fields: `description`, `compare_at_price`, `vendor`, `product_type`, `handle`, `tags`
- `compare_at_price: z.number().positive().nullable().optional()` — rejects 0/negative at schema level
- `vendor/product_type: z.string().trim().max(200)` — length enforced
- `handle: z.string().trim().regex(HANDLE_REGEX).max(200)` — URL-safe validation
- `tags: z.array(z.string().trim().max(100)).max(100)` — bounded array
- Handle collision: app-level `productHandleExists()` check + DB unique constraint (23505 catch at line 121)
- Auto-slugging: `slugifyHandle()` with `-2`, `-3` collision suffixes (line 110-111)
- Empty handle → saved as `null` (line 106: `handle = p.handle`, line 117: parameter `$22` = `handle`)
- Tags normalized via `normalizeTags()` — trims, deduplicates, case-preserves
- All queries parameterized ($1-$23) — no string interpolation

### Product Update (PUT /api/products/:id)
- Partial schema (`.partial()`) — only sent fields are updated
- `patchEntries()` extracts only fields present in raw body (prevents schema defaults from overwriting)
- Handle uniqueness checked on update with `excludeId` parameter
- Tags normalized before persist (line 132)
- All queries parameterized

### Product Read (GET /api/products)
- `compare_at_price::float8` cast — correct numeric-to-float conversion
- No filtering/exclusion of S1 fields

### Collections CRUD
- GET/POST/PUT/DELETE all present with proper auth middleware
- POST: name uniqueness enforced (23505 catch, line 225)
- PUT: partial update via `patchEntries()`
- DELETE: transaction with activity log (line 247-268)

### Product-Collection Membership (PUT /api/products/:id/collections)
- Transaction: begin → validate product → validate collection IDs → delete all → insert selected → commit (line 284-328)
- Correct REPLACE semantics (not append)
- `collectionIds` deduplicated via `new Set()` (line 291)

### Activity Logs
- Only on delete/archive (line 166, 190) — NOT on create/update — correct scope control

**No issues found.**

---

## Area 3: Pricing/Accounting Safety ✅ PASS

**File:** `apps/admin-api/src/services/pricing.ts` (97 lines)

### Verification
- **`compare_at_price` references in pricing.ts:** **ZERO** ✅
- **`PriceComponents` type:** 5 fields only — `net_weight`, `making_charge`, `stone_charge`, `other_charge`, `gst_rate` ✅
- **`calculateUnitPrice`:** `net_weight × silverRate + making_charge + stone_charge + other_charge` — unchanged ✅
- **`calculateFinalPrice`:** `unitPrice + calculateTax(unitPrice, gstRate)` — unchanged ✅
- **No 92.8 fallback:** `getCurrentSilverRate()` returns `null` when no rate exists; callers must handle ✅
- **No pricing redesign:** Formula unchanged from pre-S1 ✅

### Cross-file grep verification
- `compare_at_price` appears ONLY in:
  - `catalog.ts` — write path (INSERT/UPDATE) ✅
  - `shopify.ts` — no-op fast path guard (line 443) ✅
  - `Products.tsx` — UI display (line 260-266) ✅
  - `pricing-compare-at-price.test.ts` — regression test ✅
- **ZERO references in:** pricing.ts, invoice_items, accounting, ledger, sales_returns, GST calculations ✅

**No issues found. Pricing is completely isolated.**

---

## Area 4: Database/Migration Safety ✅ PASS

- All queries in `catalog.ts` and `shopify.ts` use parameterized queries (`$1`, `$2`, etc.)
- No template literals in SQL strings
- Migration uses `IF NOT EXISTS` / `IF EXISTS` for idempotency
- No existing columns dropped or renamed
- No existing data modified (backfill uses `ON CONFLICT DO NOTHING`)
- `products.collection` column preserved alongside new normalized model

**No issues found.**

---

## Area 5: Shopify Sync Integrity ⚠️ WARN

**File:** `apps/admin-api/src/routes/shopify.ts` (1181 lines)

### Finding 1: Missing `identifier` in productSet mutation — ⚠️ HIGH

**Location:** `shopify.ts:62-67` (mutation definition) + `shopify.ts:464-467` (`applySet` function)

**Issue:** The `productSet` mutation is defined as:
```graphql
mutation ProductSet($input: ProductSetInput!, $key: String!) {
  productSet(input: $input) @idempotent(key: $key) { ... }
}
```

The Shopify `productSet` mutation requires an `identifier: ProductSetIdentifiers` parameter to update an existing product. Without it, the mutation always **creates** a new product.

At line 465, the code attempts to pass the product ID:
```typescript
const input = { ...buildProductSetInput(product, price, id ? variantId : null, shopifyCollectionIds), ...(id ? { id } : {}) };
```

However, this adds `id` as a field **inside the input object**, not as the separate `identifier` parameter. The `ProductSetInput` type does not have a top-level `id` field — Shopify silently ignores unknown fields. So the mutation creates a new product every time.

**Impact:**
- The no-op fast path (lines 431-448) covers cases where nothing changed — so no Shopify API call is made
- But when product data DOES change (price, title, stock, etc.), the fast path doesn't apply, and a **duplicate product is created** instead of updating the existing one
- The `@idempotent(key: $key)` directive only deduplicates within the same key window. Content changes → new key → new product

**Mitigating factor:** Currently all Shopify verification is MOCKED. This is a known limitation that would become critical when live Shopify push is enabled.

**Fix:**
1. Add `identifier` parameter to the mutation:
```graphql
mutation ProductSet($identifier: ProductSetIdentifiers, $input: ProductSetInput!, $key: String!) {
  productSet(identifier: $identifier, input: $input) @idempotent(key: $key) { ... }
}
```
2. Pass identifier when updating:
```typescript
const applySet = async (id: string | null) => {
  const input = buildProductSetInput(product, price, id ? variantId : null, shopifyCollectionIds);
  const variables: Record<string, unknown> = { input, key };
  if (id) variables.identifier = { id };
  const result = await client.query<ShopifyProductSetResponse>(productSetMutation, variables);
  // ...
};
```

### Finding 2: Deprecated `bodyHtml` in productQuery — ⚠️ LOW

**Location:** `shopify.ts:20`

The productQuery reads `bodyHtml` which is deprecated in Shopify's 2026-07 API (should be `descriptionHtml`). The write path correctly uses `descriptionHtml`. Deprecated but functional.

**Fix:** Change `bodyHtml` to `descriptionHtml` in the productQuery.

### Other sync observations (all PASS):
- **No-op fast path** (lines 431-448): Comprehensive — checks price, title, status, inventory, vendor, productType, handle, tags, description, barcode, compare_at_price, collections, metafields. Correct.
- **buildProductSetInput** (lines 239-264): Correctly maps all S1 fields to Shopify `ProductSetInput`. Variant input uses correct fields: `id`, `sku`, `price`, `barcode`, `compareAtPrice`, `optionValues`.
- **buildJewelleryMetafields** (lines 223-237): Correct namespace `jewellery`, correct types (`single_line_text_field`, `number_decimal`), weights only when > 0, `making_charge_note` is display-only text.
- **syncCollections** (lines 959-1001): Create-by-handle idempotency — checks remote handle before creating, links existing remotes. Correct.
- **escapeHtml** (line 203-205): Covers all 5 HTML special characters (`&`, `<`, `>`, `"`, `'`). Complete.
- **plainTextToHtml** (line 207-208): Splits by newlines, wraps each in `<p>`, escaped. Safe.
- **buildDescriptionHtml** (lines 211-221): Uses description if provided, otherwise generates from category/purity/collection/net_weight — all escaped. No XSS vectors.

---

## Area 6: Frontend Correctness ✅ PASS

**File:** `apps/billing-web/src/views/Products.tsx` (428 lines)

### ProductForm (inline component, lines 324-427)

**S1 Fields Load/Save:**
- ✅ All S1 fields in form state: `description`, `compare_at_price`, `vendor`, `product_type`, `handle`, `tags`
- ✅ `useEffect` loads collections from `/api/collections` and product's collections from `/api/products/:id/collections`
- ✅ `save()` sends all S1 fields via POST/PUT
- ✅ `vendor`/`product_type` empty → `null` (line 357-358)
- ✅ `handle` empty → `null` (line 359)
- ✅ `handle` validated against `HANDLE_REGEX` client-side (line 353)
- ✅ `tags`: `form.tags.split(',').map(t => t.trim()).filter(Boolean)` — correct (line 361)
- ✅ `compare_at_price`: `Number(form.compare_at_price) > 0 ? Number(form.compare_at_price) : null` — 0/negative → null (line 360)
- ✅ Collection IDs sent via PUT to `/api/products/:id/collections` (line 372)

**Collection Picker:**
- ✅ Loads all collections from `/api/collections` on mount
- ✅ Loads product's current collections on mount
- ✅ Checkbox UI with correct checked state
- ✅ Only renders when `allCollections.length > 0` (line 409) — graceful empty state
- ✅ Save sends correct payload

### ProductDetail (lines 201-321)

**Storefront (Shopify) Panel:**
- ✅ Panel exists at lines 289-301
- ✅ Displays: description, vendor, product_type, handle
- ✅ Tags rendered as `Badge` with `color="slate"` (line 294) — correct
- ✅ Collections rendered as `Badge` with `color="violet"` (line 298) — correct (violet is in Badge palette)
- ✅ Graceful empty states ("No tags", "None")

**Compare-at Price Callout:**
- ✅ Callout exists at lines 260-266
- ✅ Only appears when `Number(product.compare_at_price) > 0`
- ✅ Clearly labeled: "Shopify Storefront Compare-at Price" + "Marketing only — does not affect ERP pricing"
- ✅ Visually separated in amber box

**Pricing Safety:**
- ✅ `compare_at_price` visually separated from ERP pricing fields
- ✅ No UI path allows `compare_at_price` to modify `unit_price`, `making_charge`, etc.
- ✅ ERP pricing uses `calculateUnitPrice(product, rate)` — independent of `compare_at_price`

### Scope Control
- ✅ No media/image upload UI
- ✅ No SEO fields
- ✅ No multi-variant UI
- ✅ No object storage/CDN references
- ✅ No new npm dependencies

**No issues found.**

---

## Area 7: Security ✅ PASS

### SQL Injection
- ✅ All queries parameterized (`$1`, `$2`, etc.)
- ✅ No template literals in SQL strings
- ✅ `patchEntries()` generates column names from Zod schema keys (not user input)
- ✅ Dynamic SQL in PUT `/api/products/:id` (line 140-141) uses schema-derived keys, not user input

### Authorization / RBAC
- ✅ All new routes enforce authentication + RBAC scope:
  - `GET /api/products` → `inventory.product.view`
  - `POST /api/products` → `inventory.product.create`
  - `PUT /api/products/:id` → `inventory.product.edit`
  - `DELETE /api/products/:id` → `inventory.product.archive`
  - `POST /api/products/bulk-delete` → `inventory.product.archive`
  - `GET /api/collections` → `inventory.product.view`
  - `POST /api/collections` → `inventory.product.edit`
  - `PUT /api/collections/:id` → `inventory.product.edit`
  - `DELETE /api/collections/:id` → `inventory.product.edit`
  - `GET /api/products/:id/collections` → `inventory.product.view`
  - `PUT /api/products/:id/collections` → `inventory.product.edit`
- ✅ No IDOR — products fetched by ID from params, scoped to auth
- ✅ Collection membership validated in transaction (product + collection IDs checked)

### XSS
- ✅ `escapeHtml()` covers all 5 HTML special characters
- ✅ `plainTextToHtml()` escapes all user input before HTML generation
- ✅ `buildDescriptionHtml()` escapes all interpolated values
- ✅ Frontend uses React JSX (auto-escapes) — no `dangerouslySetInnerHTML`

### Credentials / Secrets
- ✅ No hardcoded tokens, API keys, or passwords in changed files
- ✅ `SHOPIFY_ADMIN_ACCESS_TOKEN` never logged or exposed in API responses
- ✅ `.env` files in `.gitignore`
- ✅ Test files don't contain real secrets

### Handle Race Condition
- ✅ Handle uniqueness enforced at DB level (partial unique index)
- ✅ App-level check via `productHandleExists()` before insert
- ✅ DB unique constraint catch (23505) as fallback (line 121-123)
- ✅ TOCTOU race: possible in theory but mitigated by DB constraint + 23505 catch

**No issues found.**

---

## Area 8: Tests ✅ PASS

**Independent test run:** 200/200 pass, 0 fail

### S1-specific test coverage:
- **pricing-compare-at-price.test.ts:** 7 tests — verifies compare_at_price is ignored by all pricing functions
- **catalog-helpers.test.ts:** 10 tests — `slugifyHandle`, `normalizeTags`, `productHandleExists`
- **catalog-regression.test.ts:** 9 tests — route guards, schema parsing, handle uniqueness, collection membership
- **shopify-helpers.test.ts:** 14 tests — `setsEqual`, `escapeHtml`, `plainTextToHtml`, `buildDescriptionHtml`, `buildJewelleryMetafields`, `buildProductSetInput`

### Test file security:
- ✅ No leaked secrets, tokens, or credentials
- ✅ Test data is synthetic (no real product/customer data)

---

## Area 9: Type Definitions ✅ PASS

**File:** `apps/billing-web/src/lib/types.ts`

### Product type (lines 55-90):
- ✅ All S1 fields present: `description`, `compare_at_price`, `vendor`, `product_type`, `handle`, `tags`
- ✅ Correct types: `compare_at_price: number | null`, `vendor: string | null`, `handle: string | null`, `tags: string[]`

### ProductCollection type (lines 92-99):
- ✅ All fields: `id`, `name`, `handle`, `shopify_collection_id`, `product_count?`, `created_at`

---

## Area 10: Scope Control ✅ PASS

- ✅ `pricing.ts`: UNCHANGED (97 lines, same exports, same logic) — no new exports, no modified logic
- ✅ Invoice routes: unchanged
- ✅ Accounting routes: unchanged
- ✅ Inventory/stock routes: unchanged
- ✅ POS: unchanged
- ✅ Razorpay: unchanged
- ✅ No multi-variant product model changes
- ✅ No new npm dependencies added for S1
- ✅ `products.collection` column preserved alongside new normalized model

---

## Area 11: Migration Cleanup ✅ PASS

### UAT Cleanup Verified:
- Products: 0 UAT products remain (3 deleted)
- Collections: 0 UAT collections remain (4 deleted)
- Memberships: 0 UAT memberships remain
- Activity logs: preserved (S1 UAT entries cleaned)
- Price snapshots: 84 preserved

### Baseline Hash Verification (all 8 tables MATCH):
| Table | Baseline | Actual | Status |
|-------|----------|--------|--------|
| invoices | 27 | 27 | ✅ MATCH |
| invoice_items | 33 | 33 | ✅ MATCH |
| product_price_snapshots | 84 | 84 | ✅ MATCH |
| sales_returns | 1 | 1 | ✅ MATCH |
| purchase_invoices | 5 | 5 | ✅ MATCH |
| purchase_returns | 0 | 0 | ✅ MATCH |
| stock_movements | 52 | 52 | ✅ MATCH |
| ledger_entries | 26 | 26 | ✅ MATCH |

---

## Findings Summary

| # | Severity | Area | File:Line | Finding | Impact | Fix |
|---|----------|------|-----------|---------|--------|-----|
| 1 | ⚠️ HIGH | 5 | shopify.ts:62-67, 464-467 | Missing `identifier` parameter in `productSet` mutation — updates create duplicates | Content changes → duplicate products on Shopify | Add `identifier: ProductSetIdentifiers` to mutation + pass when updating |
| 2 | ⚠️ LOW | 5 | shopify.ts:20 | Deprecated `bodyHtml` in productQuery | May break in future Shopify API versions | Change to `descriptionHtml` |

---

## Build Verification

| Check | Status |
|-------|--------|
| TypeScript (admin-api) | ✅ CLEAN |
| TypeScript (billing-web) | ✅ CLEAN |
| Tests (200/200) | ✅ PASS |
| tsc --noEmit (both apps) | ✅ CLEAN |

---

## Final Verdict: ⚠️ READY AFTER FIXES

**Rationale:**
- 10 of 11 review areas PASS cleanly
- 1 area (Shopify sync integrity) has a HIGH finding: missing `identifier` parameter in `productSet` mutation
- This finding is **currently non-impactful** because all Shopify verification is MOCKED
- But it **must be fixed before enabling live Shopify push** to prevent product duplication
- All other code, tests, types, security, and scope controls are verified correct

**Required before live Shopify push:**
1. Fix finding #1 (add `identifier` parameter to `productSet` mutation)
2. Fix finding #2 (migrate `bodyHtml` to `descriptionHtml` in productQuery)

**No blockers for ERP-only operations** (pricing, invoicing, inventory, collections CRUD).
