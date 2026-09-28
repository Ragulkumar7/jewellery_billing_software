import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const catalogSource = readFileSync(join(import.meta.dirname, "catalog.ts"), "utf-8");

const GENERATE_ROUTE = 'catalogRouter.post("/api/products/:id/barcode/generate"';
const generateBlock = (() => {
  const start = catalogSource.indexOf(GENERATE_ROUTE);
  const end = catalogSource.indexOf('catalogRouter.get("/api/products/export"');
  assert.ok(start > 0, "the per-product generate route must exist");
  return catalogSource.slice(start, end);
})();

// ---------------------------------------------------------------------------
// RBAC — generating a code is a catalog write, not a read.
// ---------------------------------------------------------------------------
test("barcode guard: generation requires inventory.product.edit", () => {
  assert.match(
    catalogSource,
    /catalogRouter\.post\("\/api\/products\/:id\/barcode\/generate", authenticate, requireScope\("inventory\.product\.edit"\)/,
  );
});

test("barcode guard: generation is not reachable without a configured database", () => {
  assert.match(generateBlock, /if \(!pool\) return res\.status\(503\)/);
});

// ---------------------------------------------------------------------------
// The point of the route: reuse the single server-authoritative allocator.
// ---------------------------------------------------------------------------
test("barcode guard: generation allocates through the existing nextBarcode allocator", () => {
  assert.match(generateBlock, /const barcode = await nextBarcode\(client\)/, "no second allocation scheme may be introduced");
});

test("barcode guard: the code is allocated on the transaction client, before the write that carries it", () => {
  const beginAt = generateBlock.indexOf('await client.query("begin")');
  const nextvalAt = generateBlock.indexOf("await nextBarcode(client)");
  const insertAt = generateBlock.indexOf("update products set barcode");
  assert.ok(beginAt > -1, "generation must run in a transaction");
  assert.ok(nextvalAt > beginAt, "allocation must happen after BEGIN");
  assert.ok(nextvalAt < insertAt, "allocation must happen before the row that carries it is written");
  assert.doesNotMatch(generateBlock, /nextBarcode\(pool\)/, "allocating on the pool would decouple the value from the row");
});

test("barcode guard: generation never trusts a caller-supplied code", () => {
  assert.doesNotMatch(generateBlock, /req\.body/, "the code must be allocated server-side, never taken from the request");
  assert.doesNotMatch(generateBlock, /parseBarcodeInput/, "a generated code is in the reserved namespace and must not be re-validated as a manual one");
});

test("barcode guard: generation cannot replace an existing code", () => {
  assert.match(generateBlock, /if \(previous !== null\)[\s\S]{0,200}status\(409\)/, "an assigned code may already be on printed stock");
  assert.doesNotMatch(generateBlock, /if \(previous === /, "generation has no no-op branch: an assigned product is a conflict, not a success");
  assert.ok(
    generateBlock.indexOf("status(409)") < generateBlock.indexOf("await nextBarcode(client)"),
    "the conflict must be decided before a sequence value is burned",
  );
});

test("barcode guard: the 409 names the existing code and points at the replacement route", () => {
  assert.match(generateBlock, /already has barcode \$\{previous\}/);
  assert.match(generateBlock, /replacement endpoint/);
});

test("barcode guard: generation answers 404 for a missing product", () => {
  assert.match(generateBlock, /if \(!current\.rows\[0\]\)[\s\S]{0,200}status\(404\)/);
});

// ---------------------------------------------------------------------------
// Auditability — an operator must be able to see who issued a code.
// ---------------------------------------------------------------------------
test("barcode guard: generation is transactional and row-locked", () => {
  assert.match(generateBlock, /await client\.query\("begin"\)/);
  assert.match(generateBlock, /from products where id = \$1 for update/);
  assert.match(generateBlock, /await client\.query\("commit"\)/);
  assert.match(generateBlock, /rollback"\)\.catch/);
});

test("barcode guard: generation records the user, the null previous value and the new code", () => {
  assert.match(generateBlock, /'Generated Barcode'/);
  assert.match(generateBlock, /previous_value, new_value/);
  assert.match(generateBlock, /req\.auth\?\.userId \?\? null/);
  assert.match(generateBlock, /JSON\.stringify\(\{ barcode: null \}\)/);
  assert.match(generateBlock, /JSON\.stringify\(\{ barcode \}\)/);
});

test("barcode guard: generation returns the updated product identity and the new code", () => {
  assert.match(generateBlock, /res\.json\(\{ success: true, data: \{ \.\.\.rows\[0\], changed: true \} \}\)/);
});

test("barcode guard: a unique violation during generation is a 409", () => {
  assert.match(generateBlock, /code === "23505"[\s\S]{0,160}status\(409\)/);
});

// ---------------------------------------------------------------------------
// Regression — the routes the label UI depends on must not have been disturbed.
// ---------------------------------------------------------------------------
test("barcode guard: the audited replacement route is unchanged by the generate route", () => {
  const replacementBlock = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
    catalogSource.indexOf(GENERATE_ROUTE),
  );
  assert.match(replacementBlock, /'Replaced Barcode'/);
  assert.match(replacementBlock, /from products where id = \$1 for update/);
  assert.doesNotMatch(replacementBlock, /nextBarcode/, "replacement stays a caller-supplied code path");
});

test("barcode guard: the generic product update still refuses a barcode in the body", () => {
  assert.match(catalogSource, /Barcode cannot be changed through this endpoint/);
});
