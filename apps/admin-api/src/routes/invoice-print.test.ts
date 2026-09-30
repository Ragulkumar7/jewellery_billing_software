import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authenticate, requireScope, scopeFilter, type AuthenticatedRequest } from "../middleware/authorization.js";

const salesSource = readFileSync(join(import.meta.dirname, "sales.ts"), "utf-8");
const printQuerySource = readFileSync(join(import.meta.dirname, "../services/document-print-query.ts"), "utf-8");

const PRINT_ROUTE = 'salesRouter.get("/api/sales/invoices/:id/print"';

function printRouteLine(): string {
  const line = salesSource.split("\n").find((candidate) => candidate.includes(PRINT_ROUTE));
  assert.ok(line, "the print route must exist");
  return line as string;
}

// The regression that started this batch: the browser opened the print URL
// directly, which sends no Authorization header, so the correctly
// authenticated endpoint answered 401. These guards pin the endpoint's
// security contract so the fix cannot be "reverted" by dropping auth.
test("invoice print route: requires authentication", () => {
  assert.match(printRouteLine(), /authenticate/);
});

test("invoice print route: requires the sales.invoice.print permission", () => {
  assert.match(printRouteLine(), /requireScope\("sales\.invoice\.print"/);
});

test("invoice print route: still applies the own-scope owner filter", () => {
  assert.match(salesSource, /scopeFilter\(req, "sales\.invoice\.print", "i\.salesperson_id", params\)/);
  assert.match(salesSource, /where i\.id = \$1\$\{ownerFilter \? ` and \$\{ownerFilter\}` : ""\}/);
});

test("invoice print route: returns 404 rather than an empty document for an unknown invoice", () => {
  assert.match(salesSource, /if \(!invoice\) return res\.status\(404\)\.json\(\{ success: false, message: "Invoice not found" \}\)/);
});

test("invoice print route: never accepts a token from a query parameter", () => {
  const routeBody = salesSource.slice(salesSource.indexOf(PRINT_ROUTE), salesSource.indexOf(PRINT_ROUTE) + 4000);
  assert.doesNotMatch(routeBody, /req\.query\.token/);
  assert.doesNotMatch(routeBody, /req\.query\.access_token/);
});

// Regression: the items query was bound to `invoice.id`, but the invoice
// projection above it selects display columns only. That made the bound value
// undefined, so `where it.invoice_id = $1` matched NULL and every printed
// invoice silently rendered "This invoice has no line items" while still
// showing correct totals. The binding must be a value that always exists.
test("invoice print route: binds the line-item lookup to the id from the request", () => {
  assert.match(
    salesSource,
    /from invoice_items it where it\.invoice_id = \$1 order by it\.created_at`,\s*\[req\.params\.id\]/,
    "the items query must bind req.params.id, never an unselected column",
  );
  assert.doesNotMatch(
    salesSource,
    /from invoice_items it where it\.invoice_id = \$1 order by it\.created_at`,\s*\[invoice\.id\]/,
    "invoice.id is not selected by the invoice projection and would bind NULL",
  );
});

test("invoice print route: projects every field the renderer reads", () => {
  const projection = salesSource.slice(salesSource.indexOf(PRINT_ROUTE));
  for (const column of [
    "i.invoice_number", "i.invoice_type", "i.invoice_date", "i.status", "i.payment_status",
    "i.customer_name", "i.customer_mobile", "i.source", "i.shopify_order_id", "i.notes",
    "i.silver_rate", "i.subtotal", "i.discount", "i.gst_amount", "i.round_off",
    "i.grand_total", "i.amount_paid", "i.outstanding_balance",
    "c.billing_address", "c.shipping_address", "c.gst_number", "c.email",
  ]) {
    assert.ok(projection.includes(column), `print route must project ${column}`);
  }
});

test("invoice print route: resolves each line's image from that line's own product", () => {
  // The media fallback chain is shared by all six print routes, so these
  // assertions target the fragment each route interpolates rather than one route.
  assert.match(salesSource, /\$\{printItemImageSelect\}/, "the print route must interpolate the shared image selection");

  const selection = printQuerySource.slice(
    printQuerySource.indexOf("export const printItemImageSelect"),
  );
  assert.notEqual(selection, "", "the shared print query must define a line image selection");

  assert.match(selection, /select pm\.thumb_url from product_media pm where pm\.product_id = it\.product_id and pm\.thumb_url is not null order by pm\.position limit 1/);
  assert.match(selection, /select pm\.src from product_media pm where pm\.product_id = it\.product_id order by pm\.position limit 1/);
  assert.match(selection, /select p\.image_url from products p where p\.id = it\.product_id/);
  assert.match(selection, /\) as image_src/);

  const thumbAt = selection.indexOf("pm.thumb_url");
  const srcAt = selection.indexOf("pm.src");
  const productAt = selection.indexOf("p.image_url");
  assert.ok(thumbAt < srcAt, "the thumbnail must be preferred over the full-size source");
  assert.ok(srcAt < productAt, "media must be preferred over the legacy product image");

  assert.doesNotMatch(selection, /i\.product_id/, "a line image must never be bound to the invoice");
});

// A separate query per line would make a 40-line invoice 40 round trips.
test("invoice print route: fetches every line image in a single joined query", () => {
  const printRoute = salesSource.slice(salesSource.indexOf(PRINT_ROUTE));
  const itemsQuery = printRoute.slice(printRoute.indexOf("const itemsResult"));
  const upToPayments = itemsQuery.slice(0, itemsQuery.indexOf("const paymentsResult"));

  assert.equal((upToPayments.match(/await pool\.query\(/g) || []).length, 1);
  assert.doesNotMatch(upToPayments, /for\s*\(\s*const\s+\w+\s+of\s+items/);
});

// Behavioural checks of the exact guard chain the print route mounts.
test("invoice print guards: an unauthenticated request is rejected with 401", async () => {
  const req = { header: () => undefined } as unknown as AuthenticatedRequest;
  let status = 0;
  let body: { success?: boolean; message?: string } = {};
  const res = {
    status(code: number) { status = code; return this; },
    json(payload: typeof body) { body = payload; return this; },
  } as never;
  await authenticate(req, res, () => assert.fail("next must not be called without a token"));
  assert.equal(status, 401);
  assert.equal(body.success, false);
  assert.equal(body.message, "Authentication required");
});

test("invoice print guards: an authenticated user without the print permission gets 403", () => {
  const guard = requireScope("sales.invoice.print", "salesperson_id");
  const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["sales.invoice.view"]), scopes: new Map() } } as unknown as AuthenticatedRequest;
  let status = 0;
  let body: { message?: string } = {};
  const res = {
    status(code: number) { status = code; return this; },
    json(payload: { message?: string }) { body = payload; return this; },
  } as never;
  guard(req, res, () => assert.fail("next must not be called without the permission"));
  assert.equal(status, 403);
  assert.match(body.message ?? "", /sales\.invoice\.print/);
});

test("invoice print guards: a user holding the print permission passes with own scope", () => {
  const guard = requireScope("sales.invoice.print", "salesperson_id");
  const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["sales.invoice.print"]), scopes: new Map([["sales.invoice.print", "own"]]) } } as unknown as AuthenticatedRequest;
  let nextCalled = false;
  guard(req, {} as never, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test("invoice print guards: own scope restricts the query to the caller's invoices", () => {
  const params: unknown[] = ["invoice-1"];
  const req = { auth: { userId: "user-9", permissions: new Set(["sales.invoice.print"]), scopes: new Map([["sales.invoice.print", "own"]]) } } as unknown as AuthenticatedRequest;
  const filter = scopeFilter(req, "sales.invoice.print", "i.salesperson_id", params);
  assert.equal(filter, "i.salesperson_id = $2");
  assert.deepEqual(params, ["invoice-1", "user-9"]);
});

test("invoice print guards: all scope adds no owner predicate and leaks no user id", () => {
  const params: unknown[] = ["invoice-1"];
  const req = { auth: { userId: "user-9", permissions: new Set(["sales.invoice.print"]), scopes: new Map([["sales.invoice.print", "all"]]) } } as unknown as AuthenticatedRequest;
  const filter = scopeFilter(req, "sales.invoice.print", "i.salesperson_id", params);
  assert.equal(filter, "");
  assert.deepEqual(params, ["invoice-1"]);
});
