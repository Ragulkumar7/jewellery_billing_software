import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const salesSource = readFileSync(join(import.meta.dirname, "sales.ts"), "utf-8");
const returnsSource = readFileSync(join(import.meta.dirname, "returns.ts"), "utf-8");

// R1 regression guard: the payment route must update both payment_status AND status.
test("R1 regression: invoice payment route updates status column", () => {
  // The fix adds status = $5 to the UPDATE query so invoice.status transitions to
  // 'Paid' or 'Partially Paid' alongside payment_status.
  assert.match(
    salesSource,
    /update invoices set.*status = \$5/,
    "Invoice UPDATE must include status = $5 to sync invoice status on payment",
  );
});

test("R1 regression: newStatus logic transitions to Paid when outstanding is 0", () => {
  // Verify the status transition logic exists: outstanding <= 0 → "Paid", otherwise "Partially Paid"
  assert.match(
    salesSource,
    /newOutstanding <= 0 \? "Paid" : "Partially Paid"/,
    "Status transition must set 'Paid' when outstanding_balance reaches 0",
  );
});

test("R1 regression: Cancelled/Returned/Draft invoices are rejected for payment", () => {
  assert.match(
    salesSource,
    /\["Cancelled", "Returned", "Draft"\]\.includes\(invoice\.status\)/,
    "Payment on Cancelled/Returned/Draft invoices must be rejected",
  );
});

// ---------------------------------------------------------------------------
// Batch 1 Part B: price overrides are draft-only. A non-draft create carrying a
// priceOverride must be rejected and the standalone override endpoint must
// refuse every non-Draft invoice. The message is a fixed, verbatim UX contract
// surfaced in the billing UI.
// ---------------------------------------------------------------------------
const OVERRIDE_MESSAGE = "Price override is only allowed for draft invoices. Use an adjustment/credit note workflow for finalized invoices.";

test("B1 regression: create flow rejects priceOverride on non-draft invoices with the verbatim Part B message", () => {
  assert.match(
    salesSource,
    new RegExp(`line\\.priceOverride !== undefined && !input\\.draft`),
    "A confirmed invoice create carrying a priceOverride must be rejected",
  );
  assert.ok(
    salesSource.includes(`"${OVERRIDE_MESSAGE}"`),
    "The create-flow rejection must use the exact Part B user-facing message",
  );
});

test("B1 regression: price-override endpoint rejects every non-Draft invoice", () => {
  assert.match(
    salesSource,
    /if \(invoice\.status !== "Draft"\) throw conflict\("Price override is only allowed for draft invoices/,
    "The standalone override endpoint must only accept Draft invoices",
  );
});

// ---------------------------------------------------------------------------
// Batch 1 Part D: cancellation is gate-guarded against gateway payments and
// returns money already received (manual payments only) via the same
// Outgoing/Refund + ledger + audit pattern sales-returns uses.
// ---------------------------------------------------------------------------
test("B1 regression: cancel refuses while a captured gateway payment exists", () => {
  assert.match(
    salesSource,
    /select payment_number, gateway_payment_id from payments where reference = \$1 and status = 'Completed' and gateway_payment_id is not null/,
    "Cancel must look for captured gateway payments on the invoice",
  );
  assert.ok(
    salesSource.includes("the ERP does not fake gateway refunds"),
    "The cancel guard must never silently write an ERP-only refund for a gateway payment",
  );
});

test("B1 regression: cancel refunds prior manual payments minus already-issued refunds", () => {
  assert.match(
    salesSource,
    /select coalesce\(sum\(p\.amount\), 0\)::float8 as refunded/,
    "Cancel must sum prior refunds to avoid double-returning money",
  );
  assert.match(
    salesSource,
    /sr\.return_number = p\.reference/,
    "Prior refunds must be joined on return_number (the sales-returns refund pattern)",
  );
  assert.match(
    salesSource,
    /refundOnCancel = round2\(Math\.max\(0, Number\(invoice\.amount_paid\) - priorRefunded\)\)/,
    "Refund-on-cancel must be the paid amount net of refunds already issued",
  );
  assert.match(
    salesSource,
    /'Invoice Cancellation Refund', \$1, \$2, 0/,
    "The refund must post a matching reversal ledger entry",
  );
  assert.match(
    salesSource,
    /'Recorded Cancellation Refund'/,
    "The refund must be audited as an ERP record, not claimed as an actual payout",
  );
});

// ---------------------------------------------------------------------------
// Batch 1 Part G: held bills must never fabricate a "Walk-in Customer" when the
// user did not pick one — the schema accepts an explicit no-customer state.
// ---------------------------------------------------------------------------
test("B1 regression: heldBillSchema accepts a null customer without a walk-in default", () => {
  assert.match(
    returnsSource,
    /customerName: z\.string\(\)\.nullable\(\)\.optional\(\)/,
    "customerName must be explicitly nullable/optional — no fabricated walk-in default",
  );
  assert.doesNotMatch(
    returnsSource,
    /customerName: z\.string\(\)\.default\("Walk-in Customer"\)/,
    "The fabricated Walk-in Customer default must be gone",
  );
});

// ---------------------------------------------------------------------------
// Batch 2: cancellation must reverse the customer totals the confirmation
// credited — total_purchases by the still-standing invoice value (net of
// returns already reversed) and outstanding_balance by what was still owed —
// mirroring the sales-returns reversal. Draft invoices never credited the
// customer, so the reversal lives inside the non-Draft block.
// ---------------------------------------------------------------------------
test("B2 regression: cancel reverses the customer totals credited at confirmation", () => {
  assert.match(
    salesSource,
    /update customers set total_purchases = greatest\(0, total_purchases - \$1\), outstanding_balance = greatest\(0, outstanding_balance - \$2\) where id = \$3/,
    "Cancel must reverse customer total_purchases and outstanding_balance like sales-returns does",
  );
  assert.match(
    salesSource,
    /select coalesce\(sum\(grand_total\), 0\)::float8 as returned_total from sales_returns where invoice_id = \$1 and status = 'Processed'/,
    "The reversal must net out amounts already reversed by processed Sales Returns",
  );
  assert.match(
    salesSource,
    /if \(invoice\.status !== "Draft"\) \{/,
    "The reversal must sit in the non-Draft block — Draft invoices never credited the customer",
  );
});

// ---------------------------------------------------------------------------
// Batch 2 F14: every confirmation flow that records an advance payment must
// post BOTH a payments row AND a matching ledger_entries row inside the same
// transaction — the write-only ledger journal must stay complete. This applies
// to the create-and-confirm path (persistInvoiceAndStock) and the draft-confirm
// path (/api/sales/invoices/:id/confirm). Exactly one ledger entry per payment.
// ---------------------------------------------------------------------------
test("F14 regression: create-and-confirm advance payment posts a payments row AND a ledger entry", () => {
  assert.match(
    salesSource,
    /if \(input\.amountPaid > 0\) \{[\s\S]*?insert into payments \([\s\S]*?const sign = ledgerSign\("Incoming", "Invoice Payment", input\.amountPaid\);[\s\S]*?insert into ledger_entries \(transaction_type, reference, debit, credit, description, created_by\) values \('Incoming Payment', \$1, \$2, \$3, \$4, \$5\)/,
    "persistInvoiceAndStock must insert the payments row AND its ledger entry together when amountPaid > 0",
  );
  assert.match(
    salesSource,
    /insert into ledger_entries \(transaction_type, reference, debit, credit, description, created_by\) values \('Incoming Payment', \$1, \$2, \$3, \$4, \$5\)[\s\S]*?`Payment received on invoice \$\{invoice\.invoice_number\}`/,
    "The confirmation ledger entry must use the canonical 'Incoming Payment' ledger convention",
  );
});

test("F14 regression: draft-confirm advance payment posts a payments row AND a ledger entry", () => {
  assert.match(
    salesSource,
    /if \(amountPaid > 0\) \{[\s\S]*?insert into payments \([\s\S]*?const sign = ledgerSign\("Incoming", "Invoice Payment", amountPaid\);[\s\S]*?insert into ledger_entries \(transaction_type, reference, debit, credit, description, created_by\) values \('Incoming Payment', \$1, \$2, \$3, \$4, \$5\)/,
    "The draft-confirm route must insert the payments row AND its ledger entry together when amountPaid > 0",
  );
});

test("F14 regression: every payments INSERT is matched by a ledger_entries INSERT", () => {
  const paymentsCount = (salesSource.match(/insert into payments \(/g) ?? []).length;
  const ledgerCount = (salesSource.match(/insert into ledger_entries \(/g) ?? []).length;
  assert.ok(
    paymentsCount > 0 && paymentsCount === ledgerCount,
    `Expected every payments INSERT to have a matching ledger_entries INSERT (payments=${paymentsCount}, ledger=${ledgerCount})`,
  );
});
