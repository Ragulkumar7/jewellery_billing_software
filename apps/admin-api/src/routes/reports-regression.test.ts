import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const reportsSource = readFileSync(join(import.meta.dirname, "reports.ts"), "utf-8");

// ---------------------------------------------------------------------------
// Batch 2: the purchase GST report must read the taxable base from the
// pre-discount subtotal, exactly as computePurchaseTotals taxes each line
// (GST is computed on the pre-discount line total). Before the fix the report
// subtracted the discount, so gst_amount could never reconcile against the
// displayed taxable_value at any single rate.
// ---------------------------------------------------------------------------
test("B2 regression: purchase GST report uses the pre-discount subtotal as taxable base", () => {
  assert.match(
    reportsSource,
    /select i\.pi_number[^)]*i\.subtotal::float8 as taxable_value, i\.discount::float8 as discount,[\s\S]*?from purchase_invoices/s,
    "The purchase GST query must read taxable_value from i.subtotal, not (i.subtotal - i.discount)",
  );
  assert.doesNotMatch(
    reportsSource,
    /\(i\.subtotal - i\.discount\)::float8 as taxable_value/,
    "The discount must not be subtracted from the purchase taxable base",
  );
});