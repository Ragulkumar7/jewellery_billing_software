import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import { describeScan, isGeneratedBarcode, normalizeScannedCode, resolveScan } from '@/lib/barcode-lookup';
import type { Product } from '@/lib/types';

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p1',
    sku: 'SKU-1',
    name: 'Silver Ring',
    category: 'Silver',
    collection: null,
    purity: '92.5',
    gross_weight: 10,
    net_weight: 9,
    stone_weight: 0,
    making_charge: 100,
    stone_charge: 0,
    other_charge: 0,
    hallmark: null,
    gst_rate: 3,
    stock_qty: 5,
    min_stock_qty: 1,
    image_url: null,
    barcode: 'OPL000000001',
    reserved_qty: 0,
    sold_qty: 0,
    status: 'Active',
    description: '',
    seo_title: null,
    seo_description: null,
    compare_at_price: null,
    vendor: null,
    product_type: null,
    handle: null,
    tags: [],
    ...overrides,
  } as Product;
}

describe('normalizeScannedCode', () => {
  it('trims and uppercases a scanned code', () => {
    expect(normalizeScannedCode('  opl000000001 \n')).toBe('OPL000000001');
  });

  it('leaves a legacy manual code untouched apart from case', () => {
    expect(normalizeScannedCode(' abc-123 ')).toBe('ABC-123');
  });
});

describe('isGeneratedBarcode', () => {
  it('recognises a system-issued code', () => {
    expect(isGeneratedBarcode('OPL000000001')).toBe(true);
  });

  it('rejects the reserved prefix when the shape is wrong', () => {
    expect(isGeneratedBarcode('OPL123')).toBe(false);
    expect(isGeneratedBarcode('OPL00000000A')).toBe(false);
  });

  it('rejects a legacy code and empty values', () => {
    expect(isGeneratedBarcode('100')).toBe(false);
    expect(isGeneratedBarcode(null)).toBe(false);
    expect(isGeneratedBarcode('')).toBe(false);
  });
});

describe('resolveScan', () => {
  it('returns empty without calling the lookup', async () => {
    const lookup = vi.fn();
    const result = await resolveScan('   ', lookup);
    expect(result).toEqual({ kind: 'empty' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('looks up the normalized code and returns the product', async () => {
    const found = product();
    const lookup = vi.fn().mockResolvedValue(found);
    const result = await resolveScan(' opl000000001 ', lookup);
    expect(lookup).toHaveBeenCalledWith('OPL000000001');
    expect(result).toEqual({ kind: 'found', code: 'OPL000000001', product: found });
  });

  it('reports not-found for a 404 instead of an error', async () => {
    const lookup = vi.fn().mockRejectedValue(new ApiError(404, 'No product found for barcode ABC'));
    expect(await resolveScan('ABC', lookup)).toEqual({ kind: 'not-found', code: 'ABC' });
  });

  it('reports the server message for a rejected code', async () => {
    const lookup = vi.fn().mockRejectedValue(new ApiError(400, 'Barcode may only contain letters and digits'));
    expect(await resolveScan('bad code!', lookup)).toEqual({
      kind: 'invalid',
      code: 'BAD CODE!',
      message: 'Barcode may only contain letters and digits',
    });
  });

  it('reports a generic error for a non-API failure', async () => {
    const lookup = vi.fn().mockRejectedValue(new Error('network down'));
    expect(await resolveScan('OPL000000001', lookup)).toEqual({
      kind: 'error',
      code: 'OPL000000001',
      message: 'network down',
    });
  });
});

describe('describeScan', () => {
  it('identifies the scanned product', () => {
    expect(describeScan({ kind: 'found', code: 'OPL000000001', product: product() })).toBe(
      'SKU-1 — Silver Ring (OPL000000001)',
    );
  });

  it('names the unmatched code', () => {
    expect(describeScan({ kind: 'not-found', code: 'ZZZ' })).toBe('No product carries barcode ZZZ');
  });

  it('renders nothing for an empty scan', () => {
    expect(describeScan({ kind: 'empty' })).toBe('');
  });
});
