// Canonical financial engine (INR) — the single, authoritative home for all
// money math in the ERP.
//
// Every route and service previously carried a private copy of these helpers
// (round2, computeTotals, computePurchaseTotals, computeReturnTotals, and the
// paise conversions). Duplicated formulas drift: one copy rounds the invoice
// delicately differently and the GST report reconciles against nothing. This
// module is the one source of truth; routes/services import from here and
// re-export only where a public module surface (or a test import contract)
// requires it.
//
// Money model:
//   * All rupee amounts are rounded to 2 decimals with round2 (the same policy
//     everywhere: Math.round((n + Number.EPSILON) * 100) / 100).
//   * Grand totals round to the nearest rupee; the difference is captured in
//     roundOff so subtotal + gstAmount + roundOff === grandTotal.
//   * Rupee<->paise conversion is the ONLY money path toward the Razorpay
//     gateway (Razorpay works in paise).

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// ERP amounts are rupees with two decimals; Razorpay works in paise.
export function rupeesToPaise(rupees: number): number {
  return Math.round(round2(Math.max(0, rupees)) * 100);
}

export function paiseToRupees(paise: number): number {
  return round2(paise / 100);
}

// Derive the invoice payment status from the outstanding balance. This is the
// canonical rule used by every payment path (manual, accounts, purchases,
// Razorpay): fully settled → "Paid", anything still owed → "Partially Paid".
export function derivePaymentStatus(outstanding: number): "Paid" | "Partially Paid" {
  return outstanding <= 0 ? "Paid" : "Partially Paid";
}

// ---------------------------------------------------------------------------
// Sales invoice / order totals (computeTotals)
// ---------------------------------------------------------------------------

export type InvoiceItemizedLine = {
  unitPrice: number;
  quantity: number;
  gstRate: number;
  lineTotal: number;
  lineDiscount: number;
  lineGst: number;
};

export type InvoiceTotals = {
  lines: InvoiceItemizedLine[];
  subtotal: number;
  discount: number;
  gstAmount: number;
  roundOff: number;
  grandTotal: number;
};

// Invoice-creation convention (sales + Shopify draft orders): the discount is
// allocated proportionally across the priced lines, GST is applied per line on
// the post-discount taxable value, and the grand total rounds to the nearest
// rupee with the difference captured in roundOff. A zero-discount invoice is
// exact: grandTotal === subtotal + gstAmount.
export function computeTotals(lines: { unitPrice: number; quantity: number; gstRate: number }[], discount: number): InvoiceTotals {
  const itemized = lines.map((l) => ({ ...l, lineTotal: round2(l.unitPrice * l.quantity) }));
  const grossSubtotal = itemized.reduce((s, l) => s + l.lineTotal, 0);
  const safeDiscount = round2(Math.min(Math.max(0, discount), grossSubtotal));
  let subtotal = 0;
  let gstAmount = 0;
  const allocated = itemized.map((l) => {
    const alloc = grossSubtotal ? round2(safeDiscount * l.lineTotal / grossSubtotal) : 0;
    const taxable = round2(l.lineTotal - alloc);
    const lineGst = round2(taxable * (l.gstRate / 100));
    subtotal += taxable;
    gstAmount += lineGst;
    return { ...l, lineDiscount: alloc, lineGst };
  });
  subtotal = round2(subtotal);
  gstAmount = round2(gstAmount);
  const beforeRound = subtotal + gstAmount;
  const grandTotal = Math.round(beforeRound);
  const roundOff = round2(grandTotal - beforeRound);
  return { lines: allocated, subtotal, discount: safeDiscount, gstAmount, roundOff, grandTotal };
}

// ---------------------------------------------------------------------------
// Purchase invoice totals (computePurchaseTotals)
// ---------------------------------------------------------------------------

export type PurchaseTotals = {
  subtotal: number;
  discount: number;
  gstAmount: number;
  roundOff: number;
  grandTotal: number;
};

// Purchase convention: line totals are themselves post-discount (the discount
// is applied against the gross at the top), GST is computed on each line's
// PRE-discount gross value, and the whole-invoice discount is subtracted once
// from the taxable base. Purchases therefore tax differently from sales —
// deliberately, and the GST report reads the purchase taxable base straight
// from i.subtotal (the pre-discount sum) to reconcile with gst_amount.
export function computePurchaseTotals(lines: { lineTotal: number; gstRate: number }[], discount: number): PurchaseTotals {
  const subtotal = round2(lines.reduce((s, l) => s + l.lineTotal, 0));
  const safeDiscount = round2(Math.min(Math.max(0, discount), subtotal));
  const gstAmount = round2(lines.reduce((s, l) => s + round2(l.lineTotal * (l.gstRate / 100)), 0));
  const beforeRound = subtotal - safeDiscount + gstAmount;
  const grandTotal = Math.round(beforeRound);
  const roundOff = round2(grandTotal - beforeRound);
  return { subtotal, discount: safeDiscount, gstAmount, roundOff, grandTotal };
}

// ---------------------------------------------------------------------------
// Sales return totals (computeReturnTotals)
// ---------------------------------------------------------------------------

export type ReturnTotals = {
  subtotal: number;
  discount: number;
  gstAmount: number;
  roundOff: number;
  grandTotal: number;
};

// Return convention: the returned lines are taxed at their original rates and
// the ORIGINAL invoice's discount is allocated proportionally across them, so
// a full return reproduces the invoice totals exactly (roundOff included) and
// a partial return keeps the discount share proportional. Never trust a
// client-supplied return total — always re-derive from the invoiced lines.
export function computeReturnTotals(lines: { lineTotal: number; gstRate: number }[], invoice: { subtotal: string | number; discount: string | number }): ReturnTotals {
  const grossSubtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const invoiceGross = Number(invoice.subtotal) + Number(invoice.discount);
  const discountShare = invoiceGross > 0 ? round2(Number(invoice.discount) * grossSubtotal / invoiceGross) : 0;
  let subtotal = 0;
  let gstAmount = 0;
  for (const line of lines) {
    const allocated = grossSubtotal > 0 ? round2(discountShare * line.lineTotal / grossSubtotal) : 0;
    const taxable = round2(line.lineTotal - allocated);
    subtotal += taxable;
    gstAmount += round2(taxable * (line.gstRate / 100));
  }
  subtotal = round2(subtotal);
  gstAmount = round2(gstAmount);
  const beforeRound = subtotal + gstAmount;
  const grandTotal = Math.round(beforeRound);
  return { subtotal, discount: discountShare, gstAmount, roundOff: round2(grandTotal - beforeRound), grandTotal };
}