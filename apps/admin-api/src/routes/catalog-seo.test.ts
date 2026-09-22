import { test } from 'node:test';
import assert from 'node:assert/strict';
import { productSchema } from './catalog.js';

const base = { name: 'Test Product', sku: 'SKU-1' };

test('productSchema accepts seo_title up to 70 characters and trims it', () => {
  const parsed = productSchema.safeParse({ ...base, seo_title: '  Antique Silver Bangle  ' });
  assert.equal(parsed.success, true);
  if (parsed.success) assert.equal(parsed.data.seo_title, 'Antique Silver Bangle');
});

test('productSchema rejects seo_title over 70 characters', () => {
  const parsed = productSchema.safeParse({ ...base, seo_title: 'x'.repeat(71) });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.ok(parsed.error.issues.some((i) => i.path[0] === 'seo_title' && /70 characters/.test(i.message)));
  }
});

test('productSchema accepts seo_description up to 320 characters', () => {
  const parsed = productSchema.safeParse({ ...base, seo_description: 'd'.repeat(320) });
  assert.equal(parsed.success, true);
});

test('productSchema rejects seo_description over 320 characters', () => {
  const parsed = productSchema.safeParse({ ...base, seo_description: 'd'.repeat(321) });
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.ok(parsed.error.issues.some((i) => i.path[0] === 'seo_description' && /320 characters/.test(i.message)));
  }
});

test('productSchema accepts null and omitted seo fields', () => {
  assert.equal(productSchema.safeParse({ ...base, seo_title: null, seo_description: null }).success, true);
  assert.equal(productSchema.safeParse(base).success, true);
});

test('productSchema partial accepts a single seo field (PUT path)', () => {
  const parsed = productSchema.partial().safeParse({ seo_title: 'T' });
  assert.equal(parsed.success, true);
  if (parsed.success) assert.equal(parsed.data.seo_title, 'T');
});