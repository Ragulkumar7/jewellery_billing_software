import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setsEqual,
  escapeHtml,
  plainTextToHtml,
  buildDescriptionHtml,
  buildJewelleryMetafields,
  buildProductSetInput,
  buildProductSetVariables,
  buildSkuMap,
  productQuery,
  productSetMutation,
} from './shopify.js';

// ---------------------------------------------------------------------------
// setsEqual
// ---------------------------------------------------------------------------
test('setsEqual matches unordered collections', () => {
  assert.equal(setsEqual(['a', 'b', 'c'], ['c', 'a', 'b']), true);
  assert.equal(setsEqual([], []), true);
});

test('setsEqual rejects size or membership differences', () => {
  assert.equal(setsEqual(['a', 'b'], ['a']), false);
  assert.equal(setsEqual(['a', 'b'], ['a', 'c']), false);
});

// ---------------------------------------------------------------------------
// escapeHtml / plainTextToHtml
// ---------------------------------------------------------------------------
test('escapeHtml escapes the five HTML special characters', () => {
  assert.equal(escapeHtml(`<b>&"'`), '&lt;b&gt;&amp;&quot;&#39;');
});

test('plainTextToHtml wraps each line in a paragraph', () => {
  assert.equal(plainTextToHtml('line1\nline2'), '<p>line1</p><p>line2</p>');
  assert.equal(plainTextToHtml('<script>'), '<p>&lt;script&gt;</p>');
});

// ---------------------------------------------------------------------------
// buildDescriptionHtml
// ---------------------------------------------------------------------------
test('buildDescriptionHtml prefers an explicit description', () => {
  const html = buildDescriptionHtml({ description: 'Handmade <b>bangle</b>\nSecond line', category: 'Bangles', purity: '92.5' });
  assert.equal(html, '<p>Handmade &lt;b&gt;bangle&lt;/b&gt;</p><p>Second line</p>');
});

test('buildDescriptionHtml falls back to Category/Purity/Collection/Net Weight metadata', () => {
  const html = buildDescriptionHtml({ category: 'Bangles', purity: '92.5', collection: 'Classic', net_weight: 10.5 });
  assert.match(html, /<p>Category: Bangles<\/p>/);
  assert.match(html, /<p>Purity: 92\.5<\/p>/);
  assert.match(html, /<p>Collection: Classic<\/p>/);
  assert.match(html, /<p>Net Weight: 10\.5g<\/p>/);
});

test('buildDescriptionHtml omits empty metadata segments', () => {
  const html = buildDescriptionHtml({ category: '', purity: '', collection: '', net_weight: 0 });
  assert.equal(html, '');
});

test('buildDescriptionHtml escapes fallback metadata', () => {
  const html = buildDescriptionHtml({ category: '<Cat>' });
  assert.equal(html, '<p>Category: &lt;Cat&gt;</p>');
});

// ---------------------------------------------------------------------------
// buildJewelleryMetafields
// ---------------------------------------------------------------------------
const VARIANT_ID = 'gid://shopify/ProductVariant/123';

test('buildJewelleryMetafields builds owner-scoped metafields with the jewellery namespace', () => {
  const mfs = buildJewelleryMetafields({ purity: '92.5', hallmark: 'H11' }, VARIANT_ID);
  assert.ok(mfs.length >= 2);
  for (const mf of mfs) {
    assert.equal(mf.ownerId, VARIANT_ID);
    assert.equal(mf.namespace, 'jewellery');
  }
});

test('buildJewelleryMetafields emits weight metafields only when > 0', () => {
  const mfs = buildJewelleryMetafields({ gross_weight: 5, net_weight: 0, stone_weight: 3.2 }, VARIANT_ID);
  const keys = mfs.map((m) => m.key);
  assert.ok(keys.includes('gross_weight'));
  assert.ok(!keys.includes('net_weight'), 'zero net weight must not emit a metafield');
  assert.ok(keys.includes('stone_weight'));
  const gross = mfs.find((m) => m.key === 'gross_weight');
  assert.equal(gross?.type, 'number_decimal');
});

test('buildJewelleryMetafields renders making_charge_note both ways', () => {
  const included = buildJewelleryMetafields({ making_charge: 100 }, VARIANT_ID).find((m) => m.key === 'making_charge_note');
  const excluded = buildJewelleryMetafields({ making_charge: 0 }, VARIANT_ID).find((m) => m.key === 'making_charge_note');
  assert.equal(included?.value, 'Making charge included');
  assert.equal(excluded?.value, 'No making charge');
});

test('buildJewelleryMetafields skips blank optional values but always keeps the note', () => {
  const mfs = buildJewelleryMetafields({ purity: '', hallmark: '' }, VARIANT_ID);
  const keys = mfs.map((m) => m.key);
  assert.ok(!keys.includes('purity'));
  assert.ok(!keys.includes('hallmark'));
  assert.equal(mfs.length, 1);
  assert.equal(keys[0], 'making_charge_note');
});

// ---------------------------------------------------------------------------
// buildProductSetInput
// ---------------------------------------------------------------------------
const basicProduct = {
  name: 'Silver Bangle', sku: 'SB-001', status: 'Active',
  category: 'Bangles', vendor: 'Opal Line', product_type: 'Bangles',
};

test('buildProductSetInput emits the ERP-owned title/sku/price with fixed price format', () => {
  const input = buildProductSetInput(basicProduct, 1234.5, null);
  assert.equal(input.title, 'Silver Bangle');
  assert.equal(input.status, 'ACTIVE');
  const variantA = (input.variants as Record<string, unknown>[])[0];
  assert.ok(variantA);
  assert.equal(variantA.sku, 'SB-001');
  assert.equal(variantA.price, '1234.50');
  assert.equal(variantA.id, undefined);
});

test('buildProductSetInput attaches the variant id when provided', () => {
  const input = buildProductSetInput(basicProduct, 100, 'gid://shopify/ProductVariant/9');
  const variantB = (input.variants as Record<string, unknown>[])[0];
  assert.ok(variantB);
  assert.equal(variantB.id, 'gid://shopify/ProductVariant/9');
});

test('buildProductSetInput maps Inactive to DRAFT', () => {
  const input = buildProductSetInput({ ...basicProduct, status: 'Inactive' }, 100, null);
  assert.equal(input.status, 'DRAFT');
});

test('buildProductSetInput falls back productType to category and vendor to Opal Line', () => {
  const noType = buildProductSetInput({ ...basicProduct, product_type: '', vendor: '' }, 100, null);
  assert.equal(noType.productType, 'Bangles');
  assert.equal(noType.vendor, 'Opal Line');
  const generic = buildProductSetInput({ ...basicProduct, product_type: '', category: '', vendor: '' }, 100, null);
  assert.equal(generic.productType, 'Silver');
});

test('buildProductSetInput only includes handle/collections/compareAtPrice when meaningful', () => {
  const input = buildProductSetInput(basicProduct, 100, null);
  assert.equal(input.handle, undefined);
  assert.equal(input.collections, undefined);
  const variantPlain = (input.variants as Record<string, unknown>[])[0];
  assert.ok(variantPlain);
  assert.equal(variantPlain.compareAtPrice, undefined);

  const withExtras = buildProductSetInput(
    { ...basicProduct, handle: 'silver-bangle', compare_at_price: 2999 },
    100,
    null,
    ['gid://shopify/Collection/77'],
  );
  assert.equal(withExtras.handle, 'silver-bangle');
  assert.deepEqual(withExtras.collections, ['gid://shopify/Collection/77']);
  const variantExtras = (withExtras.variants as Record<string, unknown>[])[0];
  assert.ok(variantExtras);
  assert.equal(variantExtras.compareAtPrice, '2999.00');
});

test('buildProductSetInput normalizes tags and honors description over metadata fallback', () => {
  const input = buildProductSetInput({ ...basicProduct, tags: [' Gold ', 'gold', '  '], description: 'A bangle' }, 100, null);
  assert.deepEqual(input.tags, ['Gold', 'gold']);
  assert.equal(input.descriptionHtml, '<p>A bangle</p>');
});

// ---------------------------------------------------------------------------
// S1-F001 regression: productSet identifier parameter (create vs update path)
// ---------------------------------------------------------------------------
const PRODUCT_ID = 'gid://shopify/Product/77';

test('S1-F001: create path variables omit identifier and input omits id', () => {
  const input = buildProductSetInput(basicProduct, 100, null);
  assert.equal('id' in input, false, 'ProductSetInput must not contain a product id');
  const variables = buildProductSetVariables(input, 'k1', null);
  assert.equal('identifier' in variables, false, 'create path must not send identifier');
  assert.deepEqual(Object.keys(variables).sort(), ['input', 'key']);
});

test('S1-F001: update path passes identifier as a separate variable with id', () => {
  const input = buildProductSetInput(basicProduct, 100, 'gid://shopify/ProductVariant/9');
  assert.equal('id' in input, false, 'ProductSetInput must not contain a product id');
  const variables = buildProductSetVariables(input, 'k1', PRODUCT_ID);
  assert.deepEqual(variables.identifier, { id: PRODUCT_ID });
});

test('S1-F001: mutation declares identifier as its own GraphQL parameter', () => {
  assert.match(productSetMutation, /\$identifier: ProductSetIdentifiers/);
  assert.match(productSetMutation, /productSet\(identifier: \$identifier, input: \$input\)/);
  assert.doesNotMatch(productSetMutation, /input: \$input, identifier: \$identifier/);
});

test('S1-F001: idempotency key is preserved in the mutation and variables', () => {
  assert.match(productSetMutation, /@idempotent\(key: \$key\)/);
  const variables = buildProductSetVariables({ title: 'X' }, 'opalline:fixed-key', PRODUCT_ID);
  assert.equal(variables.key, 'opalline:fixed-key');
});

// ---------------------------------------------------------------------------
// S1-F002 regression: product query uses descriptionHtml, never bodyHtml
// ---------------------------------------------------------------------------
test('S1-F002: product query fetches descriptionHtml', () => {
  assert.match(productQuery, /\bdescriptionHtml\b/);
});

test('S1-F002: product query no longer references bodyHtml', () => {
  assert.doesNotMatch(productQuery, /\bbodyHtml\b/);
});

// ---------------------------------------------------------------------------
// S1-F002 no-op fast path: sku map carries fetched description for comparison
// ---------------------------------------------------------------------------
test('S1-F002: buildSkuMap carries descriptionHtml so the no-op fast path can compare', () => {
  const products = [
    {
      id: 'gid://shopify/Product/1',
      title: 'Silver Bangle',
      status: 'ACTIVE',
      descriptionHtml: '<p>A bangle</p>',
      vendor: 'Opal Line',
      productType: 'Bangles',
      handle: 'silver-bangle',
      tags: [],
      collections: { edges: [] },
      variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1', sku: 'SB-001', price: '100.00', barcode: null, compareAtPrice: null, grams: null, inventoryQuantity: 5, inventoryItem: { id: 'gid://shopify/InventoryItem/1' }, metafields: { edges: [] } } }] },
    },
  ];
  const skuMap = buildSkuMap(products as Parameters<typeof buildSkuMap>[0]);
  const match = skuMap.get('sb-001');
  assert.ok(match);
  assert.equal(match.descriptionHtml, '<p>A bangle</p>');
});