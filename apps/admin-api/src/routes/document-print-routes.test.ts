import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authenticate, requireScope, scopeFilter, type AuthenticatedRequest } from "../middleware/authorization.js";

const salesSource = readFileSync(join(import.meta.dirname, "sales.ts"), "utf-8");
const purchasesSource = readFileSync(join(import.meta.dirname, "purchases.ts"), "utf-8");
const returnsSource = readFileSync(join(import.meta.dirname, "returns.ts"), "utf-8");
const printQuerySource = readFileSync(join(import.meta.dirname, "../services/document-print-query.ts"), "utf-8");

type Route = {
  name: string;
  source: string;
  path: string;
  scope: string;
  ownerColumn: string;
  alias: string;
  table: string;
  notFound: string;
  /** Column prefix the header projection must use, e.g. "o" for sales_orders. */
  headerAlias: string;
  itemForeignKey: string;
};

const ROUTES: Route[] = [
  {
    name: "sales order",
    source: salesSource,
    path: 'salesRouter.get("/api/sales/orders/:id/print"',
    scope: "sales.order.view",
    ownerColumn: "o.created_by",
    alias: "o",
    table: "sales_order_items",
    notFound: "Order not found",
    headerAlias: "o",
    itemForeignKey: "it.order_id",
  },
  {
    name: "purchase order",
    source: purchasesSource,
    path: 'purchasesRouter.get("/api/purchase-orders/:id/print"',
    scope: "purchase.order.view",
    ownerColumn: "o.created_by",
    alias: "o",
    table: "po_items",
    notFound: "Purchase order not found",
    headerAlias: "o",
    itemForeignKey: "it.po_id",
  },
  {
    name: "purchase invoice",
    source: purchasesSource,
    path: 'purchasesRouter.get("/api/purchase-invoices/:id/print"',
    scope: "purchase.invoice.view",
    ownerColumn: "i.created_by",
    alias: "i",
    table: "pi_items",
    notFound: "Purchase invoice not found",
    headerAlias: "i",
    itemForeignKey: "it.pi_id",
  },
  {
    name: "purchase return",
    source: purchasesSource,
    path: 'purchasesRouter.get("/api/purchase-returns/:id/print"',
    scope: "purchase.return.view",
    ownerColumn: "r.created_by",
    alias: "r",
    table: "pr_items",
    notFound: "Purchase return not found",
    headerAlias: "r",
    itemForeignKey: "it.return_id",
  },
  {
    name: "sales return",
    source: returnsSource,
    path: 'returnsRouter.get("/api/sales/returns/:id/print"',
    scope: "sales.return.view",
    ownerColumn: "r.created_by",
    alias: "r",
    table: "return_items",
    notFound: "Sales return not found",
    headerAlias: "r",
    itemForeignKey: "it.return_id",
  },
];

function routeBody(route: Route): string {
  const start = route.source.indexOf(route.path);
  assert.notEqual(start, -1, `${route.name}: print route must exist`);
  const next = route.source.indexOf("\n});\n", start);
  return route.source.slice(start, next === -1 ? undefined : next);
}

function routeLine(route: Route): string {
  const line = route.source.split("\n").find((candidate) => candidate.includes(route.path));
  assert.ok(line, `${route.name}: print route must exist`);
  return line as string;
}

// Looked up by name so the schema guards below cannot silently retarget
// themselves if the ROUTES list is ever reordered.
function routeNamed(name: string): Route {
  const found = ROUTES.find((candidate) => candidate.name === name);
  assert.ok(found, `a ${name} print route must be configured`);
  return found;
}

for (const route of ROUTES) {
  test(`${route.name} print route: requires authentication`, () => {
    assert.match(routeLine(route), /authenticate/);
  });

  test(`${route.name} print route: reuses the document's existing view permission`, () => {
    assert.match(routeLine(route), new RegExp(`requireScope\\("${route.scope.replace(/\./g, "\\.")}"`));
  });

  test(`${route.name} print route: still applies the own-scope owner filter`, () => {
    const body = routeBody(route);
    assert.match(
      body,
      new RegExp(`scopeFilter\\(req, "${route.scope.replace(/\./g, "\\.")}", "${route.ownerColumn.replace(/\./g, "\\.")}", params\\)`),
    );
    assert.ok(
      body.includes(`where ${route.alias}.id = $1\${ownerFilter ? \` and \${ownerFilter}\` : ""}`),
      `${route.name}: the owner filter must be applied to the header query`,
    );
  });

  test(`${route.name} print route: returns 404 rather than an empty document`, () => {
    assert.match(routeBody(route), new RegExp(`if \\(!\\w+\\) return res\\.status\\(404\\)\\.json\\(\\{ success: false, message: "${route.notFound}" \\}\\)`));
  });

  test(`${route.name} print route: never accepts a token from a query parameter`, () => {
    const body = routeBody(route);
    assert.doesNotMatch(body, /req\.query\.token/);
    assert.doesNotMatch(body, /req\.query\.access_token/);
  });

  // Regression class: binding the item lookup to a header column that the
  // projection does not select yields NULL, so the document renders with
  // correct totals but silently zero line items.
  test(`${route.name} print route: binds the line-item lookup to the id from the request`, () => {
    const body = routeBody(route);
    assert.match(
      body,
      new RegExp(`where ${route.itemForeignKey.replace(/\./g, "\\.")} = \\$1 order by it\\.created_at\`, \\[req\\.params\\.id\\]`),
      `${route.name}: items query must bind req.params.id`,
    );
    assert.doesNotMatch(body, /\[(order|invoice|ret)\.id\]/, `${route.name}: binding a header id is unsafe`);
  });

  test(`${route.name} print route: resolves line images from that line's own product`, () => {
    const body = routeBody(route);
    assert.match(body, /\$\{printItemImageSelect\}/);
    const selection = printQuerySource.slice(printQuerySource.indexOf("export const printItemImageSelect"));
    assert.match(selection, /pm\.thumb_url[\s\S]*pm\.src[\s\S]*p\.image_url/);
    assert.doesNotMatch(selection, /i\.product_id/, "a line image must never be bound to the header");
  });

  test(`${route.name} print route: fetches every line image in a single query`, () => {
    const body = routeBody(route);
    const start = body.indexOf("const itemsResult");
    assert.notEqual(start, -1, `${route.name}: must fetch line items`);
    const next = body.indexOf("\n    const ", start + 1);
    const itemsQuery = body.slice(start, next === -1 ? undefined : next);
    assert.equal((itemsQuery.match(/await pool\.query\(/g) || []).length, 1, `${route.name}: one query for all line images`);
    assert.doesNotMatch(itemsQuery, /for\s*\(\s*const\s+\w+\s+of\s+items/);
  });

  test(`${route.name} print route: reads print settings through the shared helper`, () => {
    const body = routeBody(route);
    assert.match(body, /PRINT_SETTING_KEYS/);
    assert.match(body, /readPrintSettings\(settingsResult\.rows\)/);
  });
}

// No print-only permission may be invented: adding one would require a
// migration and would leave every existing role without print access.
test("no new print-only permissions are introduced for the added documents", () => {
  for (const route of ROUTES) {
    assert.doesNotMatch(routeLine(route), /\.print"/, `${route.name} must not require a print permission`);
  }
  const settingsMigration = readFileSync(join(import.meta.dirname, "../../../../infra/postgres/migrations/007_settings_seed.sql"), "utf-8");
  assert.doesNotMatch(settingsMigration, /\.print/, "print settings are read-only settings, not permissions");
});

// Schema guards. Each of these columns was verified absent in the migrations;
// if a query ever projects one, the route 500s on every print.
test("purchase order print route: never selects a per-line GST rate, because po_items has none", () => {
  const body = routeBody(routeNamed("purchase order"));
  const items = body.slice(body.indexOf("const itemsResult"));
  assert.doesNotMatch(items, /gst_rate/);
  assert.match(items, /unit_cost/);
});

test("purchase invoice print route: never selects weight or purity columns, because pi_items has none", () => {
  const body = routeBody(routeNamed("purchase invoice"));
  const items = body.slice(body.indexOf("const itemsResult"));
  assert.doesNotMatch(items, /net_weight|gross_weight|stone_weight|purity/);
  assert.match(items, /gst_rate/);
  assert.match(items, /gst_amount/);
});

test("sales return print route: joins invoice_items, because return_items stores no description", () => {
  const body = routeBody(routeNamed("sales return"));
  const items = body.slice(body.indexOf("const itemsResult"));
  assert.match(items, /from return_items it left join invoice_items ii on ii\.id = it\.invoice_item_id/);
  assert.match(items, /ii\.sku/);
  assert.match(items, /ii\.name/);
});

test("purchase return print route: never projects tax columns, because purchase_returns has only grand_total", () => {
  const body = routeBody(routeNamed("purchase return"));
  const header = body.slice(0, body.indexOf("const itemsResult"));
  assert.doesNotMatch(header, /r\.subtotal|r\.gst_amount|r\.discount|r\.round_off|r\.amount_paid|r\.outstanding_balance/);
  assert.match(header, /r\.grand_total::float8 as grand_total/);
});

test("purchase invoice print route: links payments by reference, matching the detail view", () => {
  const body = routeBody(routeNamed("purchase invoice"));
  assert.match(body, /from payments where reference = \$1 order by created_at`,\s*\[invoice\.pi_number\]/);
});

// Behavioural checks of the guard chain each print route mounts.
test("added print guards: an unauthenticated request is rejected with 401", async () => {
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

for (const route of ROUTES) {
  test(`${route.name} print guards: a user without ${route.scope} gets 403`, () => {
    const guard = requireScope(route.scope, route.ownerColumn);
    const req = { auth: { userId: "u1", sessionId: "s1", permissions: new Set(["some.other.permission"]), scopes: new Map() } } as unknown as AuthenticatedRequest;
    let status = 0;
    let body: { message?: string } = {};
    const res = {
      status(code: number) { status = code; return this; },
      json(payload: { message?: string }) { body = payload; return this; },
    } as never;
    guard(req, res, () => assert.fail("next must not be called without the permission"));
    assert.equal(status, 403);
    assert.match(body.message ?? "", new RegExp(route.scope.replace(/\./g, "\\.")));
  });

  test(`${route.name} print guards: own scope restricts the query to the caller's records`, () => {
    const params: unknown[] = ["record-1"];
    const req = { auth: { userId: "user-9", permissions: new Set([route.scope]), scopes: new Map([[route.scope, "own"]]) } } as unknown as AuthenticatedRequest;
    const filter = scopeFilter(req, route.scope, route.ownerColumn, params);
    assert.equal(filter, `${route.ownerColumn} = $2`);
    assert.deepEqual(params, ["record-1", "user-9"]);
  });

  test(`${route.name} print guards: all scope adds no owner predicate and leaks no user id`, () => {
    const params: unknown[] = ["record-1"];
    const req = { auth: { userId: "user-9", permissions: new Set([route.scope]), scopes: new Map([[route.scope, "all"]]) } } as unknown as AuthenticatedRequest;
    const filter = scopeFilter(req, route.scope, route.ownerColumn, params);
    assert.equal(filter, "");
    assert.deepEqual(params, ["record-1"]);
  });
}
