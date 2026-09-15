# Shopify Product S1 — Fix Result

**Date:** 2026-09-15
**Batch:** S1 (Shopify Product Core)
**Task:** Fix ONLY the findings from the Independent Final Review (READY AFTER FIXES)
**Final verdict:** **READY TO COMMIT**

---

## 1. Files Changed

| File | Change |
| --- | --- |
| `apps/admin-api/src/routes/shopify.ts` | S1-F001 fix, S1-F002 fix, new `buildProductSetVariables` helper, export `productSetMutation` / `productQuery` / `buildSkuMap` |
| `apps/admin-api/src/routes/shopify-helpers.test.ts` | 7 new regressions tests (requirements A–G) |

No other files modified. `pricing.ts`, `catalog.ts`, frontend, migrations, and DB schema untouched.

---

## 2. HIGH Finding Fix (S1-F001)

**What was wrong:** `productSet` mutation had no `identifier` parameter. The old `applySet` spread `{ id }` into the `ProductSetInput` object, but `id` is not a valid `ProductSetInput` field and is silently ignored by Shopify — so `productSet` always CREATED a product, even on update. Any content change that missed the no-op fast path would create a duplicate product.

**What changed (in `apps/admin-api/src/routes/shopify.ts`):**

1. **Mutation declaration (line 62):**
   ```graphql
   mutation ProductSet($identifier: ProductSetIdentifiers, $input: ProductSetInput!, $key: String!) {
     productSet(identifier: $identifier, input: $input) @idempotent(key: $key) { ... }
   }
   ```

2. **New exported helper `buildProductSetVariables(input, key, shopifyProductId)` (line 267):** returns `{ input, key }` on create and adds `identifier: { id }` only when an existing Shopify product id is passed. The comment documents the contract: the Shopify product id must pass via the separate `identifier` parameter — never as a `ProductSetInput` field.

3. **`applySet` (line 475):** input is now `buildProductSetInput(...)` with NO `id` key; variables go through `buildProductSetVariables(input, key, id)`. `id === null` → create (no `identifier` sent). `id` set → update (`identifier: { id }` sent, no `id` in input).

**Behavior preserved:** variant id passed to `buildProductSetInput` (variant identity) unchanged; idempotency key `opalline:${product.id}:${id ?? 'new'}:${price}:${fingerprint}` unchanged; stale-reference retry block untouched; no-op fast path untouched.

---

## 3. LOW Finding Fix (S1-F002)

**What was wrong:** `productQuery` fetched `bodyHtml`, which is deprecated in the Shopify 2026-07 API. Working today, at risk in future API versions.

**What changed:** `bodyHtml` → `descriptionHtml` in 5 locations in `shopify.ts`:
- Line 20: `productQuery` field list
- Line 93: `ShopifyProduct` type
- Line 115: `SkuMatch` type
- Line 175: `buildSkuMap` mapping
- Line 452: no-op fast path comparison (`existing.descriptionHtml`)

`grep` confirms zero remaining `bodyHtml` occurrences in `apps/admin-api/src` and `apps/billing-web/src`.

---

## 4. Regression Tests Added (A–G)

In `shopify-helpers.test.ts`:

| Req | Test | Proves |
| --- | --- | --- |
| A | create path variables omit identifier and input omits id | No `identifier` in variables, no `id` in `ProductSetInput` |
| B | update path passes identifier as a separate variable with id | `identifier: { id }` present, no `id` in input |
| C | mutation declares identifier as its own GraphQL parameter | `$identifier: ProductSetIdentifiers` + `productSet(identifier:, input:)` |
| D | product query fetches descriptionHtml | `productQuery` contains `descriptionHtml` |
| E | product query no longer references bodyHtml | `productQuery` has no `bodyHtml` |
| F | buildSkuMap carries descriptionHtml for no-op comparison | fetched description flows into `SkuMatch` for the no-op fast path |
| G | idempotency key preserved | `@idempotent(key: $key)` in mutation + key passes through variables unchanged |

---

## 5. Verification

| Check | Result |
| --- | --- |
| Full admin-api test suite | **207/207 PASS** (was 200/200; +7 new) |
| admin-api `tsc --noEmit` | **CLEAN** |
| billing-web `tsc -b` | **CLEAN** |
| admin-api build (tsup) | **SUCCESS** (297 ms, 382.70 KB ESM) |
| billing-web build (vite 8) | **SUCCESS** (525 ms) |
| S1 tests independently | PASS (included in 207) |
| `92.8` references | ZERO in production code (only regression-test assertions) |
| `pricing.ts` | UNCHANGED by this fix |
| `compare_at_price` ERP isolation | Preserved (zero references in `pricing.ts`; pricing-compare-at-price tests pass) |
| S2 features (media/images/SEO/CDN) | NONE introduced |
| Production Shopify API call | NONE — verification remains **MOCKED / NOT LIVE** |
| Secrets | None committed (no tokens/keys in diff) |

---

## 6. Findings Re-check

| Finding | Severity | Status |
| --- | --- | --- |
| S1-F001 — missing `identifier` in `productSet` mutation | HIGH | **FIXED** — identifier parameter + separate `identifier: { id }` on update; create/update tests pass |
| S1-F002 — deprecated `bodyHtml` in `productQuery` | LOW | **FIXED** — `descriptionHtml` in all 5 locations |

No new findings introduced.

---

## 7. Final Verdict: **READY TO COMMIT**

All `READY TO COMMIT` conditions met:
- S1-F001 fixed ✔
- S1-F002 fixed ✔
- Update-vs-create tests pass ✔
- Full regression passes (207/207, both `tsc`, both builds) ✔
- No new HIGH/CRITICAL findings ✔

Shopify verification remains MOCKED / NOT LIVE. Live-store push and media/SEO features remain deferred to S2+.