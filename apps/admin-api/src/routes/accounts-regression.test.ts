import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const accountsSource = readFileSync(join(import.meta.dirname, "accounts.ts"), "utf-8");

// R2 regression guard: paid_at must receive a timestamp, never the user UUID.
test("R2 regression: paid_at receives ISO timestamp when status=Paid", () => {
  // The fix uses new Date().toISOString() for paid_at ($11), not req.auth?.userId
  assert.match(
    accountsSource,
    /paid \? new Date\(\)\.toISOString\(\) : null/,
    "paid_at ($11) must be new Date().toISOString() when paid, not a UUID",
  );
  // Ensure userId is NOT used for paid_at — only for paid_by ($12) and created_by ($13).
  // The INSERT spans two lines, so extract the full values array block.
  const valuesMatch = accountsSource.match(
    /\[e\.category.*?req\.auth\?\.userId \?\? null\]/s,
  );
  assert.ok(valuesMatch, "Expense INSERT values array should exist");
  const userIdMatches = valuesMatch[0].match(/req\.auth\?\.userId/g);
  assert.ok(userIdMatches, "userId should appear in the values array");
  // Exactly 2: paid_by ($12) + created_by ($13). Before the fix there were 3 (paid_at got userId too).
  assert.equal(userIdMatches.length, 2, "userId should appear exactly 2 times (paid_by + created_by), not 3 (paid_at was removed)");
});

test("R2 regression: Pending expense does not set paid_at", () => {
  assert.match(
    accountsSource,
    /paid \? new Date\(\)\.toISOString\(\) : null/,
    "When not paid, paid_at must be null",
  );
});

// ---------------------------------------------------------------------------
// Batch 1 Part C: payment cancellation is gate-guarded against gateway-captured
// payments (the ERP never fakes a gateway refund) and always posts a reversal
// ledger entry so the write-only ledger journal stays complete.
// ---------------------------------------------------------------------------
test("B1 regression: cancel rejects gateway-captured payments", () => {
  assert.match(
    accountsSource,
    /if \(payment\.gateway_payment_id\)/,
    "Cancelling a payment with a gateway_payment_id must be blocked",
  );
  assert.ok(
    accountsSource.includes("the ERP does not fake gateway refunds"),
    "Gateway payments must be refunded at the gateway, never written off in the ERP",
  );
});

test("B1 regression: cancel posts an idempotent reversal ledger entry", () => {
  assert.match(
    accountsSource,
    /'Payment Cancelled', \$1, \$2, \$3/,
    "The reversed (cancelled) payment must post a ledger reversal",
  );
  assert.match(
    accountsSource,
    /reversalSign\.credit, reversalSign\.debit/,
    "The reversal must swap the original debit/credit sides",
  );
});

// ---------------------------------------------------------------------------
// Batch 2: the invoice payment UPDATE must sync invoice.status alongside
// payment_status, exactly as the sales payment route (R1) and the purchase
// invoice payment route already do (purchases.ts uses status = $4 on
// purchase_invoices).
// ---------------------------------------------------------------------------
test("B2 regression: invoice payment UPDATE syncs the status column", () => {
  assert.match(
    accountsSource,
    /update invoices set amount_paid = \$2, outstanding_balance = \$3, payment_status = \$4, status = \$4, updated_at = now\(\) where id = \$1/,
    "The invoice payment UPDATE must set status = $4 so invoice.status transitions to Paid/Partially Paid",
  );
});

// ---------------------------------------------------------------------------
// Batch 3: creating an expense with status="Paid" posts an Outgoing payment AND
// must post the matching 'Expense' ledger row inside the same transaction —
// identical semantics to the dedicated expense payment route (accounts.ts),
// which already posts a ledger entry. Without the fix, a Paid expense created
// this way recorded a payment with no journal entry (write-only ledger gap).
// ---------------------------------------------------------------------------
test("B3 regression: expense-create-Paid posts payment AND ledger entry atomically", () => {
  const paidBranch = accountsSource.match(/if \(paid\) \{[\s\S]*?insert into payments[\s\S]*?\}/);
  assert.ok(paidBranch, "The status=Paid branch must exist");
  assert.match(
    paidBranch[0],
    /insert into ledger_entries \(transaction_type, reference, debit, credit, description, created_by\) values \('Expense', \$1, \$2, 0, \$3, \$4\)/,
    "The create-with-Paid path must insert a ledger entry ('Expense', reference = expense_number, debit = amount)",
  );
  const ledgerInsideBranch = paidBranch[0].match(/insert into ledger_entries/g) ?? [];
  assert.equal(ledgerInsideBranch.length, 1, "Exactly one ledger insert inside the paid branch (no double journaling)");
});
