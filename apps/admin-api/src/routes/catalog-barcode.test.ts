import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routesDir = import.meta.dirname;
const catalogSource = readFileSync(join(routesDir, "catalog.ts"), "utf-8");
const shopifySource = readFileSync(join(routesDir, "shopify.ts"), "utf-8");
const adminPackage = JSON.parse(readFileSync(join(routesDir, "../../package.json"), "utf-8"));
const webPackage = JSON.parse(readFileSync(join(routesDir, "../../../billing-web/package.json"), "utf-8"));

// Every SQL statement in shopify.ts that writes to the products table.
const shopifyProductWrites = [...shopifySource.matchAll(/`([^`]*(?:insert into products|update products)[^`]*)`/gi)]
  .map((match) => match[1])
  .filter((sql): sql is string => sql !== undefined);

// ---------------------------------------------------------------------------
// RBAC — the barcode routes are as protected as the catalog itself. A barcode
// lookup and a barcode replacement are catalog reads/writes, so they must not
// become an unauthenticated or under-scoped side door.
// ---------------------------------------------------------------------------
test("barcode guard: exact lookup requires inventory.product.view", () => {
  assert.match(catalogSource, /catalogRouter\.get\("\/api\/products\/barcode\/:barcode", authenticate, requireScope\("inventory\.product\.view"\)/);
});

test("barcode guard: dedicated replacement requires inventory.product.edit", () => {
  assert.match(catalogSource, /catalogRouter\.put\("\/api\/products\/:id\/barcode", authenticate, requireScope\("inventory\.product\.edit"\)/);
});

test("barcode guard: CSV export requires inventory.product.view", () => {
  assert.match(catalogSource, /catalogRouter\.get\("\/api\/products\/export", authenticate, requireScope\("inventory\.product\.view"\)/);
});

test("barcode guard: the barcode route is registered before the uuid-parameterised collection route", () => {
  const barcodeRoute = catalogSource.indexOf('catalogRouter.get("/api/products/barcode/:barcode"');
  const collectionsRoute = catalogSource.indexOf('catalogRouter.get("/api/products/:id/collections"');
  assert.ok(barcodeRoute > 0, "the barcode lookup route must exist");
  assert.ok(collectionsRoute > 0, "the collection membership route must exist");
  assert.ok(barcodeRoute < collectionsRoute, "the literal `barcode` segment must be matched before `/api/products/:id/...`");
});

// ---------------------------------------------------------------------------
// Exact lookup — this is the hot path for a scanner at the counter.
// ---------------------------------------------------------------------------
test("barcode lookup matches by exact equality so the unique index is used", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.get("/api/products/barcode/:barcode"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
  );
  assert.match(block, /where p\.barcode = \$1/, "the lookup must be an index-seek equality match");
  assert.doesNotMatch(block, /like/i, "a partial match could resolve the wrong product");
  assert.doesNotMatch(block, /ilike/i, "a case-insensitive match could resolve the wrong product");
  assert.doesNotMatch(block, /starts_with|position\(/, "prefix matching is not an exact lookup");
});

test("barcode lookup normalizes before validating so a padded or lowercase scan still resolves", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.get("/api/products/barcode/:barcode"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
  );
  assert.match(block, /parseBarcodeInput\(normalizeBarcodeInput\(/, "normalize first, then validate");
});

test("barcode lookup answers 404 for an unknown barcode and 400 for a malformed one", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.get("/api/products/barcode/:barcode"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
  );
  assert.match(block, /if \(!parsed\.ok\) return res\.status\(400\)/);
  assert.match(block, /if \(!rows\[0\]\) return res\.status\(404\)/);
});

test("barcode lookup exposes available stock so the counter can act on the scan", () => {
  assert.match(catalogSource, /\(p\.stock_qty - p\.reserved_qty\)::int as available_qty/);
});

// ---------------------------------------------------------------------------
// Creation — a new SKU is always scannable.
// ---------------------------------------------------------------------------
test("barcode guard: creating a product always assigns a barcode, never NULL", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.post("/api/products"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
  );
  assert.match(
    block,
    /const barcode = barcodeDecision\.action === "assign" \? barcodeDecision\.value : await nextBarcode\(client\)/,
    "a supplied valid barcode is used, otherwise one is allocated; the column is never left NULL",
  );
});

test("barcode guard: the sequence is advanced on the transaction client, inside the insert transaction", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.post("/api/products"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
  );
  const beginAt = block.indexOf('await client.query("begin")');
  const nextvalAt = block.indexOf("await nextBarcode(client)");
  const insertAt = block.indexOf("insert into products");
  assert.ok(beginAt > -1, "create must run in a transaction");
  assert.ok(nextvalAt > beginAt, "allocation must happen after BEGIN");
  assert.ok(nextvalAt < insertAt, "allocation must happen before the row that carries it is inserted");
  assert.doesNotMatch(block, /await nextBarcode\(pool\)/, "allocating on the pool would decouple the value from the row");
});

test("barcode guard: an invalid supplied barcode is rejected with 400 before any write", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.post("/api/products"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
  );
  assert.match(block, /if \(barcodeDecision\.action === "invalid"\)[\s\S]{0,120}status\(400\)/);
});

// ---------------------------------------------------------------------------
// The generic product update must not be a barcode back door.
// ---------------------------------------------------------------------------
test("barcode guard: the generic product update rejects a barcode in the body", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
    catalogSource.indexOf('const bulkDeleteSchema'),
  );
  assert.match(block, /Object\.prototype\.hasOwnProperty\.call\(req\.body \?\? \{\}, "barcode"\)/);
  assert.match(block, /status\(400\)/);
  assert.match(block, /Barcode cannot be changed through this endpoint/);
});

test("barcode guard: the generic update never filters barcode out silently", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
    catalogSource.indexOf('const bulkDeleteSchema'),
  );
  assert.doesNotMatch(
    block,
    /\.filter\(\(\[key\]\) => key !== "barcode"\)/,
    "silently dropping the field would report success for a change that never happened",
  );
});

// ---------------------------------------------------------------------------
// Dedicated replacement — audited, locked, conflict-aware.
// ---------------------------------------------------------------------------
test("barcode replacement is transactional and row-locked", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
    catalogSource.indexOf('catalogRouter.get("/api/products/export"'),
  );
  assert.match(block, /await client\.query\("begin"\)/);
  assert.match(block, /from products where id = \$1 for update/, "the row must be locked for the transaction");
  assert.match(block, /await client\.query\("commit"\)/);
  assert.match(block, /rollback"\)\.catch/);
});

test("barcode replacement records both the old and the new value in the audit log", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
    catalogSource.indexOf('catalogRouter.get("/api/products/export"'),
  );
  assert.match(block, /previous_value, new_value/);
  assert.match(block, /'Replaced Barcode'/);
});

test("barcode replacement answers 404 for a missing product and 409 for a taken barcode", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
    catalogSource.indexOf('catalogRouter.get("/api/products/export"'),
  );
  assert.match(block, /if \(!current\.rows\[0\]\)[\s\S]{0,200}status\(404\)/);
  assert.match(block, /code === "23505"[\s\S]{0,160}status\(409\)/);
});

test("barcode replacement is a no-op when the value is unchanged, and says so", () => {
  const block = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.put("/api/products/:id/barcode"'),
    catalogSource.indexOf('catalogRouter.get("/api/products/export"'),
  );
  assert.match(block, /if \(previous === parsed\.value\)[\s\S]{0,220}changed: false/);
});

// ---------------------------------------------------------------------------
// Duplicate handling — a conflict is a 409, and the message must be truthful.
// ---------------------------------------------------------------------------
test("barcode guard: a unique violation is a 409 that names the field that actually collided", () => {
  const createBlock = catalogSource.slice(
    catalogSource.indexOf('catalogRouter.post("/api/products"'),
    catalogSource.indexOf('catalogRouter.put("/api/products/:id"'),
  );
  assert.match(createBlock, /const field = constraint\.includes\("barcode"\) \? "barcode" : constraint\.includes\("sku"\) \? "SKU" : "handle"/);
  assert.match(createBlock, /code === "23505"/);
  assert.match(createBlock, /A product with this \$\{field\} already exists/);
  assert.doesNotMatch(createBlock, /code === "23505"[\s\S]{0,600}?status\(400\)/, "a duplicate value is a conflict, not a malformed request");
});

// ---------------------------------------------------------------------------
// CSV export — the barcode belongs in the export, and the escaping must hold.
// ---------------------------------------------------------------------------
test("barcode export includes a barcode column", () => {
  const block = catalogSource.slice(catalogSource.indexOf('catalogRouter.get("/api/products/export"'), catalogSource.indexOf("const bulkDeleteSchema"));
  assert.match(block, /select sku, barcode, name, category/);
  assert.match(block, /"SKU", "Barcode", "Name"/);
});

test("barcode export escapes every cell so product names cannot inject spreadsheet formulas", () => {
  const block = catalogSource.slice(catalogSource.indexOf('catalogRouter.get("/api/products/export"'), catalogSource.indexOf("const bulkDeleteSchema"));
  assert.match(block, /escapeCsv\(Object\.values\(row\)\[index\]\)/, "no cell may reach the CSV unescaped");
  assert.match(catalogSource, /import \{ escapeCsv \} from "\.\/customers\.js"/, "reuse the existing, already-tested escapeCsv rather than a second copy");
});

test("barcode export is served as a downloadable CSV", () => {
  const block = catalogSource.slice(catalogSource.indexOf('catalogRouter.get("/api/products/export"'), catalogSource.indexOf("const bulkDeleteSchema"));
  assert.match(block, /Content-Type", "text\/csv; charset=utf-8/);
  assert.match(block, /Content-Disposition", 'attachment; filename="products\.csv"'/);
});

// ---------------------------------------------------------------------------
// Shopify — the ERP owns the barcode. Shopify receives it; it never writes it.
// ---------------------------------------------------------------------------
test("shopify guard: product writes to the products table never touch the barcode column", () => {
  assert.ok(shopifyProductWrites.length > 0, "expected to find product write statements in shopify.ts");
  for (const sql of shopifyProductWrites) {
    assert.doesNotMatch(sql, /barcode/i, "an inbound Shopify sync must never write products.barcode; the ERP owns it");
  }
});

test("shopify guard: the ERP barcode is pushed outbound when present", () => {
  assert.match(shopifySource, /\.\.\.\(product\.barcode \? \{ barcode: String\(product\.barcode\) \} : \{\}\)/);
});

test("shopify guard: an absent ERP barcode is omitted rather than sent as an empty string", () => {
  assert.doesNotMatch(shopifySource, /barcode: String\(product\.barcode \?\? ""\)/, "an empty barcode would overwrite Shopify's own value");
});

// ---------------------------------------------------------------------------
// Dependencies — exactly one new dependency, and it is frontend-only.
// ---------------------------------------------------------------------------
test("barcode guard: the API gains no new dependency; only the web app adds jsbarcode", () => {
  assert.equal(adminPackage.dependencies?.jsbarcode, undefined, "the API must not depend on a rendering library");
  assert.ok(webPackage.dependencies?.jsbarcode, "jsbarcode belongs to the web app, which renders the labels");
});

test("barcode guard: the API's own dependency list is untouched apart from what already existed", () => {
  assert.equal(adminPackage.dependencies?.["@repo/shopify"], "workspace:*");
  assert.ok(adminPackage.dependencies?.pg, "the API keeps its existing pg dependency");
});
