import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSalesReturnsSummary, ledgerSign, paymentLedgerCaseSql } from "./accounting-rules.js";

// Ledger sign rules: incoming payments and outgoing supplier payments are
// credits (they settle a receivable / payable); every other outgoing payment
// is a debit.
test("ledgerSign: incoming payments are credits", () => {
  assert.deepEqual(ledgerSign("Incoming", "Customer Payment", 100), { debit: 0, credit: 100 });
  assert.deepEqual(ledgerSign("Incoming", "Invoice Payment", 100), { debit: 0, credit: 100 });
  assert.deepEqual(ledgerSign("Incoming", "Advance Payment", 100), { debit: 0, credit: 100 });
});

test("ledgerSign: outgoing supplier payments are credits", () => {
  assert.deepEqual(ledgerSign("Outgoing", "Supplier Payment", 100), { debit: 0, credit: 100 });
});

test("ledgerSign: other outgoing payments stay debits", () => {
  assert.deepEqual(ledgerSign("Outgoing", "Refund", 100), { debit: 100, credit: 0 });
  assert.deepEqual(ledgerSign("Outgoing", "Expense Payment", 100), { debit: 100, credit: 0 });
  assert.deepEqual(ledgerSign("Outgoing", "Custom Type", 100), { debit: 100, credit: 0 });
});

test("paymentLedgerCaseSql: mirrors ledgerSign in SQL", () => {
  const { debitCase, creditCase } = paymentLedgerCaseSql();
  assert.match(debitCase, /'Outgoing'/);
  assert.match(debitCase, /'Supplier Payment'/);
  assert.match(creditCase, /'Supplier Payment'/);
  assert.match(creditCase, /'Incoming'/);
});

// Returns summary: the base is the ex-GST subtotal, full (Returned-invoice)
// returns are excluded, and date filters are bound incrementally so that a
// to-only request never leaves a positional placeholder unbound.
test("buildSalesReturnsSummary: no filters", () => {
  const { sql, params } = buildSalesReturnsSummary({});
  assert.equal(params.length, 0);
  assert.match(sql, /sum\(r\.subtotal\)/);
  assert.doesNotMatch(sql, /sum\(r\.grand_total\)/);
  assert.match(sql, /left join invoices ret_inv/);
  assert.match(sql, /<> 'Returned'/);
});

test("buildSalesReturnsSummary: from only binds $1", () => {
  const { sql, params } = buildSalesReturnsSummary({ from: "2026-09-01" });
  assert.deepEqual(params, ["2026-09-01"]);
  assert.match(sql, /r\.return_date >= \$1/);
  assert.doesNotMatch(sql, /\$2/);
});

test("buildSalesReturnsSummary: to only binds $1 (no positional $2)", () => {
  const { sql, params } = buildSalesReturnsSummary({ to: "2026-09-30" });
  assert.deepEqual(params, ["2026-09-30"]);
  assert.match(sql, /r\.return_date <= \$1/);
  assert.doesNotMatch(sql, /\$2/);
});

test("buildSalesReturnsSummary: both filters bind in order", () => {
  const { sql, params } = buildSalesReturnsSummary({ from: "2026-09-01", to: "2026-09-30" });
  assert.deepEqual(params, ["2026-09-01", "2026-09-30"]);
  assert.match(sql, /r\.return_date >= \$1/);
  assert.match(sql, /r\.return_date <= \$2/);
});