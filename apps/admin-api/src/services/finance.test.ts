import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  round2,
  rupeesToPaise,
  paiseToRupees,
  derivePaymentStatus,
  computeTotals,
  computePurchaseTotals,
  computeReturnTotals,
} from './finance.js';

// ---------------------------------------------------------------------------
// round2 — the single rounding policy for all rupee amounts
// ---------------------------------------------------------------------------
test('round2 snaps floating-point drift to 2 decimals', () => {
  assert.equal(round2(0.1 + 0.2), 0.3);
  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(454.5454), 454.55);
  assert.equal(round2(7), 7);
});

// ---------------------------------------------------------------------------
// rupeesToPaise / paiseToRupees — the ONLY money path to the Razorpay gateway
// ---------------------------------------------------------------------------
test('rupeesToPaise converts to integer paise', () => {
  assert.equal(rupeesToPaise(100.25), 10025);
  assert.equal(rupeesToPaise(0), 0);
  assert.equal(rupeesToPaise(-10), 0);
});

test('paiseToRupees converts back to rupees at 2 decimals', () => {
  assert.equal(paiseToRupees(10025), 100.25);
  assert.equal(paiseToRupees(0), 0);
});

test('rupeesToPaise and paiseToRupees round-trip', () => {
  for (const value of [0, 0.5, 1.05, 99.99, 12345.67]) {
    assert.equal(paiseToRupees(rupeesToPaise(value)), round2(value));
  }
});

// ---------------------------------------------------------------------------
// derivePaymentStatus — canonical rule for every payment path
// ---------------------------------------------------------------------------
test('derivePaymentStatus returns Paid at zero outstanding', () => {
  assert.equal(derivePaymentStatus(0), 'Paid');
  assert.equal(derivePaymentStatus(-0.01), 'Paid');
});

test('derivePaymentStatus returns Partially Paid while anything is owed', () => {
  assert.equal(derivePaymentStatus(0.01), 'Partially Paid');
  assert.equal(derivePaymentStatus(10300), 'Partially Paid');
});

// ---------------------------------------------------------------------------
// computeTotals — sales invoice/order convention
// ---------------------------------------------------------------------------
test('computeTotals with zero discount is exact', () => {
  const totals = computeTotals([{ unitPrice: 500, quantity: 2, gstRate: 3 }], 0);
  assert.equal(totals.grandTotal, 1030);
  assert.equal(totals.grandTotal, totals.subtotal + totals.gstAmount + totals.roundOff);
  assert.equal(totals.roundOff, 0);
  assert.equal(totals.discount, 0);
});

test('computeTotals allocates discount proportionally and taxes post-discount', () => {
  const totals = computeTotals(
    [
      { unitPrice: 5000, quantity: 1, gstRate: 3 },
      { unitPrice: 6000, quantity: 1, gstRate: 3 },
    ],
    1000,
  );
  assert.equal(totals.subtotal, 10000);
  assert.equal(totals.discount, 1000);
  assert.equal(totals.gstAmount, 300);
  assert.equal(totals.roundOff, 0);
  assert.equal(totals.grandTotal, 10300);
  assert.equal(totals.lines.length, 2);
});

test('computeTotals clamps a discount exceeding the gross subtotal', () => {
  // The discount clamps to the gross subtotal; the single line is then fully
  // consumed by its allocated discount, so the taxable base (and the grand
  // total at 0% GST) collapses to 0.
  const totals = computeTotals([{ unitPrice: 100, quantity: 1, gstRate: 0 }], 500);
  assert.equal(totals.discount, 100);
  assert.equal(totals.subtotal, 0);
  assert.equal(totals.grandTotal, 0);
  assert.equal(totals.roundOff, 0);
});

// ---------------------------------------------------------------------------
// computePurchaseTotals — purchase convention (GST on PRE-discount line totals)
// ---------------------------------------------------------------------------
test('computePurchaseTotals taxes each line on its pre-discount value', () => {
  const totals = computePurchaseTotals(
    [
      { lineTotal: 5000, gstRate: 3 },
      { lineTotal: 6000, gstRate: 3 },
    ],
    1000,
  );
  assert.equal(totals.subtotal, 11000);
  assert.equal(totals.discount, 1000);
  // GST is 3% of the PRE-discount line totals (150 + 180 = 330), unlike the
  // sales convention which taxes the post-discount taxable value.
  assert.equal(totals.gstAmount, 330);
  assert.equal(totals.roundOff, 0);
  assert.equal(totals.grandTotal, 10330);
});

// ---------------------------------------------------------------------------
// computeReturnTotals — return convention (proportional discount, original rates)
// ---------------------------------------------------------------------------
test('computeReturnTotals full return reproduces the invoice totals exactly', () => {
  const lines = [
    { lineTotal: 5000, gstRate: 3 },
    { lineTotal: 6000, gstRate: 3 },
  ];
  const invoice = { subtotal: '10000', discount: '1000' };
  const totals = computeReturnTotals(lines, invoice);
  assert.deepEqual(totals, { subtotal: 10000, discount: 1000, gstAmount: 300, roundOff: 0, grandTotal: 10300 });
  // A full return must equal what computeTotals produced at invoice creation.
  const original = computeTotals(
    [
      { unitPrice: 5000, quantity: 1, gstRate: 3 },
      { unitPrice: 6000, quantity: 1, gstRate: 3 },
    ],
    1000,
  );
  assert.equal(totals.grandTotal, original.grandTotal);
  assert.equal(totals.gstAmount, original.gstAmount);
  assert.equal(totals.roundOff, original.roundOff);
});

test('computeReturnTotals allocates the discount proportionally on a partial return', () => {
  const totals = computeReturnTotals([{ lineTotal: 5000, gstRate: 3 }], { subtotal: '10000', discount: '1000' });
  assert.deepEqual(totals, { subtotal: 4545.45, discount: 454.55, gstAmount: 136.36, roundOff: 0.19, grandTotal: 4682 });
});

test('computeReturnTotals with no discount is exact', () => {
  const totals = computeReturnTotals([{ lineTotal: 5150, gstRate: 3 }], { subtotal: '5150', discount: '0' });
  assert.deepEqual(totals, { subtotal: 5150, discount: 0, gstAmount: 154.5, roundOff: 0.5, grandTotal: 5305 });
});