import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { orderStatusSchema } from "./sales.js";

const salesSource = readFileSync(join(import.meta.dirname, "sales.ts"), "utf-8");
const webSource = readFileSync(
  join(import.meta.dirname, "../../../billing-web/src/views/SalesOrders.tsx"),
  "utf-8",
);

const setStatus = webSource.slice(
  webSource.indexOf("async function setStatus"),
  webSource.indexOf("async function convert"),
);

// Isolate the status route so assertions about it cannot be satisfied by
// unrelated code elsewhere in sales.ts.
const statusRoute = salesSource.slice(
  salesSource.indexOf('salesRouter.post("/api/sales/orders/:id/status"'),
  salesSource.indexOf('salesRouter.post("/api/sales/orders/:id/convert"'),
);

// ---------------------------------------------------------------------------
// The defect: SalesOrders.tsx sends `reason: null` for Confirm, but the schema
// was `z.string().max(1000).optional()`, which accepts an absent key and
// rejects an explicit null. Every confirmation therefore failed HTTP 400
// "Invalid order action" and the order stayed Draft.
// ---------------------------------------------------------------------------

test("regression: the exact payload the Confirm button sends validates", () => {
  const sentByConfirmButton = { action: "Confirm", reason: null };
  const parsed = orderStatusSchema.safeParse(sentByConfirmButton);
  assert.equal(
    parsed.success,
    true,
    `Confirm must accept reason:null (the UI sends it). Got: ${JSON.stringify(parsed.success ? parsed.data : parsed.error.issues)}`,
  );
});

test("regression: reason may be absent, a string, or null", () => {
  assert.equal(orderStatusSchema.safeParse({ action: "Confirm" }).success, true);
  assert.equal(orderStatusSchema.safeParse({ action: "Confirm", reason: null }).success, true);
  assert.equal(orderStatusSchema.safeParse({ action: "Cancel", reason: "Damaged" }).success, true);
});

test("regression: a non-string reason is still rejected (validation not weakened)", () => {
  for (const bad of [42, true, { text: "x" }, ["x"]]) {
    assert.equal(
      orderStatusSchema.safeParse({ action: "Cancel", reason: bad }).success,
      false,
      `reason: ${JSON.stringify(bad)} must not validate`,
    );
  }
});

test("regression: an unknown action is rejected", () => {
  for (const action of ["confirm", "CONFIRM", "Approve", "", "Delete"]) {
    assert.equal(orderStatusSchema.safeParse({ action, reason: null }).success, false, `action ${action} must be rejected`);
  }
});

test("regression: reason length is still bounded at 1000", () => {
  assert.equal(orderStatusSchema.safeParse({ action: "Cancel", reason: "x".repeat(1000) }).success, true);
  assert.equal(orderStatusSchema.safeParse({ action: "Cancel", reason: "x".repeat(1001) }).success, false);
});

test("regression: the order status schema matches the sibling status routes", () => {
  const purchasesSource = readFileSync(join(import.meta.dirname, "purchases.ts"), "utf-8");
  const accountsSource = readFileSync(join(import.meta.dirname, "accounts.ts"), "utf-8");
  // Every other status route accepts an explicit null reason, because every
  // other view sends one. Sales orders was the only outlier.
  assert.match(purchasesSource, /poStatusSchema = z\.object\(\{[^}]*reason: z\.string\(\)\.max\(1000\)\.optional\(\)\.nullable\(\)/);
  assert.match(purchasesSource, /piStatusSchema = z\.object\(\{[^}]*reason: z\.string\(\)\.max\(1000\)\.optional\(\)\.nullable\(\)/);
  assert.match(accountsSource, /expenseStatusSchema = z\.object\(\{[^}]*reason: z\.string\(\)\.max\(1000\)\.optional\(\)\.nullable\(\)/);
  assert.match(salesSource, /orderStatusSchema = z\.object\(\{[^}]*reason: z\.string\(\)\.max\(1000\)\.optional\(\)\.nullable\(\)/);
});

// ---------------------------------------------------------------------------
// Workflow invariants that confirmation must keep.
// ---------------------------------------------------------------------------

test("regression: the status route requires an authenticated session and a scope", () => {
  assert.match(
    statusRoute,
    /salesRouter\.post\("\/api\/sales\/orders\/:id\/status", authenticate, requireScope\("sales\.order\.view"/,
  );
});

test("regression: confirmation requires sales.order.confirm and cancellation requires sales.order.cancel", () => {
  assert.match(statusRoute, /const perm = action === "Confirm" \? "sales\.order\.confirm" : "sales\.order\.cancel"/);
  assert.match(statusRoute, /if \(!hasPerm\(req, perm\)\) return res\.status\(403\)/);
});

test("regression: only draft orders can be confirmed, and the order row is locked", () => {
  assert.match(statusRoute, /if \(action === "Confirm" && order\.status !== "Draft"\) throw conflict\(/);
  assert.match(statusRoute, /for update/);
});

test("regression: a converted order cannot be cancelled", () => {
  assert.match(statusRoute, /if \(action === "Cancel" && order\.status === "Converted"\) throw conflict\(/);
});

test("regression: the transition runs inside a transaction that commits and rolls back", () => {
  assert.match(statusRoute, /await client\.query\("begin"\)/);
  assert.match(statusRoute, /await client\.query\("commit"\)/);
  assert.match(statusRoute, /await client\.query\("rollback"\)\.catch/);
  assert.match(statusRoute, /client\.release\(\)/);
});

test("regression: the transition is owner-scoped so another user's order is not found", () => {
  assert.match(statusRoute, /scopeFilter\(req, "sales\.order\.view", "created_by", orderParams\)/);
});

test("regression: confirmation stamps confirmed_at/confirmed_by and cancellation stamps the cancelled pair", () => {
  assert.match(statusRoute, /action === "Confirm" \? "confirmed_at = now\(\), confirmed_by = \$3" : "cancelled_at = now\(\), cancelled_by = \$3"/);
});

test("regression: confirmation writes an activity log entry", () => {
  assert.match(statusRoute, /insert into activity_logs/);
  assert.match(statusRoute, /Confirmed Sales Order/);
});

test("regression: confirming creates no invoice, payment, stock movement or ledger entry", () => {
  // Confirmation is a status transition only. Invoicing, payment capture and
  // stock deduction belong to /convert, and must not leak into this route.
  assert.doesNotMatch(statusRoute, /insert into invoices/);
  assert.doesNotMatch(statusRoute, /insert into payments/);
  assert.doesNotMatch(statusRoute, /insert into stock_movements/);
  assert.doesNotMatch(statusRoute, /insert into invoice_items/);
  assert.doesNotMatch(statusRoute, /update products/);
});

test("regression: the confirm button sends the payload the schema accepts", () => {
  assert.match(
    setStatus,
    /body: JSON\.stringify\(\{ action, reason: action === 'Cancel' \? cancelReason\.trim\(\) : null \}\)/,
  );
});

test("regression: the UI refreshes the order after a successful status change", () => {
  assert.match(setStatus, /setToast\(action === 'Confirm' \? 'Order confirmed' : 'Order cancelled'\);\s*await refresh\(\);/);
});

test("regression: the UI surfaces the API error instead of claiming success", () => {
  assert.match(
    setStatus,
    /catch \(error\) \{ setToast\('Error: ' \+ \(error instanceof Error \? error\.message : 'Unable to update order'\)\); \}/,
  );
});

test("regression: a failed status change still clears the busy state", () => {
  assert.match(setStatus, /catch[\s\S]*?setBusy\(null\);/);
});

test("regression: the confirm button is hidden without the confirm permission and disabled while busy", () => {
  assert.match(webSource, /order\.status === 'Draft' && can\('sales\.order\.confirm'\)/);
  assert.match(webSource, /onClick=\{\(\) => setStatus\('Confirm'\)\} disabled=\{!!busy\}/);
});
