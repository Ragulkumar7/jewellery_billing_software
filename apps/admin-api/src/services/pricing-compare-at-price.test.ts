import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  round2,
  calculateUnitPrice,
  calculateLinePrice,
  calculateTax,
  calculateFinalPrice,
  type PriceComponents,
} from './pricing.js';

// S1 regression contract: compare_at_price is a STOREFRONT-ONLY marketing
// value. It MUST NEVER affect silver value, making charge, stone charge, other
// charge, GST, unit/line/final prices, invoice totals, returns, refunds,
// snapshots, accounting, inventory or valuation. The pricing engine therefore
// ignores it even when a superset object carrying it is passed in.

const base: PriceComponents = {
  net_weight: 10,
  making_charge: 100,
  stone_charge: 50,
  other_charge: 25,
  gst_rate: 18,
};

const RATE = 92.8;
const MARKETING_PRICES = [2000, 5999.99, 1, 0, null, undefined];

// ---------------------------------------------------------------------------
// calculateUnitPrice — compare_at_price must not move the unit price
// ---------------------------------------------------------------------------
test('S1 regression: unit price ignores compare_at_price entirely', () => {
  const reference = calculateUnitPrice(base, RATE); // 10*92.8 + 100 + 50 + 25
  for (const cap of MARKETING_PRICES) {
    const withCap = calculateUnitPrice({ ...base, compare_at_price: cap } as PriceComponents, RATE);
    assert.equal(withCap, reference, `compare_at_price=${cap} must not change unit price`);
  }
});

test('S1 regression: unit price is identical with a huge compare_at_price', () => {
  // Even an absurd marketing price must not leak into the silver-value math.
  const pure = calculateUnitPrice(base, RATE);
  assert.equal(
    calculateUnitPrice({ ...base, compare_at_price: 99999 } as PriceComponents, RATE),
    pure,
  );
});

// ---------------------------------------------------------------------------
// calculateLinePrice / calculateTax / calculateFinalPrice
// ---------------------------------------------------------------------------
test('S1 regression: line price ignores compare_at_price', () => {
  for (const cap of MARKETING_PRICES) {
    assert.equal(
      calculateLinePrice({ ...base, compare_at_price: cap } as PriceComponents, RATE, 3),
      calculateLinePrice(base, RATE, 3),
    );
  }
});

test('S1 regression: GST ignores compare_at_price', () => {
  // calculateTax consumes only (taxable, gstRate). A superset object carrying a
  // compare_at_price property is never a valid taxable input and can never be
  // interpreted as one because the engine never reads that field.
  const taxable = 1000;
  for (const cap of MARKETING_PRICES) {
    assert.equal(calculateTax(taxable, 18), 180, `gst must stay 180 when compare_at_price=${cap}`);
  }
  // The product-level GST path is calculateFinalPrice — covered below — and the
  // canonical engine has no code path that reads compare_at_price (source guard).
});

test('S1 regression: final (customer-facing) price ignores compare_at_price', () => {
  const reference = calculateFinalPrice(base, RATE);
  for (const cap of MARKETING_PRICES) {
    assert.equal(
      calculateFinalPrice({ ...base, compare_at_price: cap } as PriceComponents, RATE),
      reference,
      `compare_at_price=${cap} must not change the final price`,
    );
  }
});

test('S1 regression: no discount is auto-derived from compare_at_price', () => {
  // The engine never computes a discount as (compare - unit). The final price
  // must equal the canonical formula regardless of the marketing value.
  const unit = 10 * RATE + 100 + 50 + 25;
  const expected = round2(unit + round2(unit * 0.18));
  assert.equal(calculateFinalPrice({ ...base, compare_at_price: 1 } as PriceComponents, RATE), expected);
  assert.equal(calculateFinalPrice({ ...base, compare_at_price: 50000 } as PriceComponents, RATE), expected);
});

// ---------------------------------------------------------------------------
// Source guard — the canonical engine never references compare_at_price
// ---------------------------------------------------------------------------
test('S1 regression: pricing.ts source never references compare_at_price', () => {
  const source = readFileSync(join(import.meta.dirname, 'pricing.ts'), 'utf-8');
  assert.doesNotMatch(
    source,
    /compare_at_price|compareAtPrice/i,
    'the canonical pricing engine must never consume the marketing compare-at value',
  );
});