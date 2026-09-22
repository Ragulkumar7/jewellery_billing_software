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
  buildMediaFiles,
  buildRecoveryFiles,
  buildSeoInput,
  isInventoryInSync,
  metafieldsInSync,
  mediaIdKey,
  parseStaleMediaIds,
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
      seo: null,
      media: { edges: [] },
      collections: { edges: [] },
      variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/1', sku: 'SB-001', price: '100.00', barcode: null, compareAtPrice: null, grams: null, inventoryQuantity: 5, inventoryItem: { id: 'gid://shopify/InventoryItem/1', tracked: true }, metafields: { edges: [] } } }] },
    },
  ];
  const skuMap = buildSkuMap(products as Parameters<typeof buildSkuMap>[0]);
  const match = skuMap.get('sb-001');
  assert.ok(match);
  assert.equal(match.descriptionHtml, '<p>A bangle</p>');
});

// ---------------------------------------------------------------------------
// S2.4: product media + SEO sync helpers
// ---------------------------------------------------------------------------
test('S2.4: product query fetches seo and media edges for the no-op fast path', () => {
  assert.match(productQuery, /\bseo\s*\{\s*title\s+description\s*\}/);
  assert.match(productQuery, /media\(first: 50\)/);
  assert.match(productQuery, /edges\s*\{\s*node\s*\{\s*id\s+alt\s*\}\s*\}/);
});

test('S2.4: productSet mutation returns media edges so shopify_media_id can persist', () => {
  assert.match(productSetMutation, /media\(first: 50\)\s*\{\s*edges\s*\{\s*node\s*\{\s*id\s+alt\s*\}\s*\}\s*\}/);
});

const mediaRowFixtures = [
  { src: 'https://cdn.shopify.com/p/a.jpg', alt: 'Silver Bangle main', syncStatus: 'pending' },
  { src: 'https://cdn.shopify.com/p/b.jpg', alt: '', syncStatus: 'synced', shopifyMediaId: 'gid://shopify/MediaImage/11' },
];

test('S2.4: buildMediaFiles maps pending rows to Shopify uploads via the stored src (no gid yet)', () => {
  const files = buildMediaFiles(mediaRowFixtures);
  assert.equal(files.length, 2);
  assert.equal(files[0]?.alt, 'Silver Bangle main');
  assert.equal(files[0]?.originalSource, 'https://cdn.shopify.com/p/a.jpg');
  assert.equal('id' in (files[0] ?? {}), false, 'a pending row without a gid is uploaded from its src');
});

test('S2.4: buildMediaFiles truncates alt beyond 255 characters', () => {
  const longAlt = 'a'.repeat(400);
  const [file] = buildMediaFiles([{ src: 'https://cdn.shopify.com/p/c.jpg', alt: longAlt }]);
  assert.equal(file?.alt?.length, 255);
  assert.equal(file?.alt, 'a'.repeat(255));
});

test('S2.4: buildMediaFiles passes id for rows already synced to Shopify (updates in place, no churn)', () => {
  const [file] = buildMediaFiles([{ src: 'https://cdn.shopify.com/p/a.jpg', alt: 'main', shopifyMediaId: 'gid://shopify/MediaImage/123', syncStatus: 'synced' }]);
  assert.equal(file?.id, 'gid://shopify/MediaImage/123');
  assert.equal('mediaContentType' in (file ?? {}), false);
  assert.equal('originalSource' in (file ?? {}), false, 'id and originalSource are mutually exclusive in FileSetInput');
});

test('S2.4: buildMediaFiles reuses the stored gid for pending rows with a gid (never re-uploads bytes)', () => {
  const [file] = buildMediaFiles([{ src: 'https://cdn.shopify.com/p/a.jpg', alt: 'main', shopifyMediaId: 'gid://shopify/MediaImage/456', syncStatus: 'pending' }]);
  assert.equal(file?.id, 'gid://shopify/MediaImage/456', 'a pending row with an existing Shopify file attaches by id');
  assert.equal('originalSource' in (file ?? {}), false, 'originalSource accepts URLs only — a gid is never a valid file URL');
});

test('S2.4: buildMediaFiles omits id for brand-new rows without a shopify media id', () => {
  const [file] = buildMediaFiles([{ src: 'https://cdn.shopify.com/p/a.jpg', alt: 'main' }]);
  assert.equal('id' in (file ?? {}), false);
  assert.equal(file?.originalSource, 'https://cdn.shopify.com/p/a.jpg');
});

test('S2.4: buildProductSetInput includes files when media rows exist', () => {
  const files = buildMediaFiles(mediaRowFixtures);
  const input = buildProductSetInput(basicProduct, 100, null, [], files);
  assert.ok(Array.isArray(input.files));
  assert.equal((input.files as Array<{ originalSource: string }>)[0]?.originalSource, 'https://cdn.shopify.com/p/a.jpg');
  assert.equal((input.files as Array<{ id: string }>)[1]?.id, 'gid://shopify/MediaImage/11');
});

test('S2.12 P8: buildProductSetInput always sends files — an empty list clears ALL remote media', () => {
  const input = buildProductSetInput(basicProduct, 100, null);
  assert.ok(Array.isArray(input.files));
  assert.deepEqual(input.files, []);
});

test('S2.4: buildSeoInput falls back to name / first 160 chars of description', () => {
  const seo = buildSeoInput({ name: 'Silver Bangle', description: 'Handmade '.repeat(40) });
  assert.equal(seo.title, 'Silver Bangle');
  assert.equal(seo.description, 'Handmade '.repeat(40).slice(0, 160));
});

test('S2.4: buildSeoInput honors explicit seo fields and hard limits (70/320)', () => {
  const seo = buildSeoInput({ name: 'x', seo_title: 't'.repeat(120), seo_description: 'd'.repeat(500) });
  assert.equal(seo.title, 't'.repeat(70));
  assert.equal(seo.description, 'd'.repeat(320));
});

test('S2.4: buildProductSetInput emits seo fallback when no explicit seo passed', () => {
  const input = buildProductSetInput({ ...basicProduct, description: 'A bangle' }, 100, null);
  assert.deepEqual(input.seo, { title: 'Silver Bangle', description: 'A bangle' });
});

// ---------------------------------------------------------------------------
// S2.12 untracked-variant inventory idempotency (defect: every sync churned
// inventory + wrote a product_set log because Shopify reports 0 for untracked)
// ---------------------------------------------------------------------------
test('S2.12: product query fetches inventoryItem.tracked for untracked-variant detection', () => {
  assert.match(productQuery, /inventoryItem\s*\{\s*id\s+tracked\s*\}/);
});

test('S2.12: isInventoryInSync returns true when the variant is missing from Shopify', () => {
  assert.equal(isInventoryInSync(undefined, 10), true);
  assert.equal(isInventoryInSync(null, 10), true);
});

test('S2.12: isInventoryInSync treats untracked variants as in sync at any quantity', () => {
  const untracked = { inventoryTracked: false, inventoryQuantity: 0 } as Parameters<typeof isInventoryInSync>[0];
  assert.equal(isInventoryInSync(untracked, 10), true);
  assert.equal(isInventoryInSync(untracked, 0), true);
});

test('S2.12: isInventoryInSync compares quantity only for tracked variants', () => {
  const tracked = { inventoryTracked: true, inventoryQuantity: 5 } as Parameters<typeof isInventoryInSync>[0];
  assert.equal(isInventoryInSync(tracked, 5), true);
  assert.equal(isInventoryInSync(tracked, 7), false);
  const nullQty = { inventoryTracked: true, inventoryQuantity: null } as Parameters<typeof isInventoryInSync>[0];
  assert.equal(isInventoryInSync(nullQty, 7), false, 'a tracked variant with unknown quantity still needs a push');
});

test('S2.12: buildSkuMap carries inventoryTracked from the inventory item', () => {
  const products = [
    {
      id: 'gid://shopify/Product/2',
      title: 'Untracked Ring',
      status: 'ACTIVE',
      descriptionHtml: null,
      vendor: 'Opal Line',
      productType: 'Rings',
      handle: 'untracked-ring',
      tags: [],
      seo: null,
      media: { edges: [] },
      collections: { edges: [] },
      variants: { edges: [{ node: { id: 'gid://shopify/ProductVariant/2', sku: 'UR-001', price: '50.00', barcode: null, compareAtPrice: null, grams: null, inventoryQuantity: 0, inventoryItem: { id: 'gid://shopify/InventoryItem/2', tracked: false }, metafields: { edges: [] } } }] },
    },
  ];
  const skuMap = buildSkuMap(products as Parameters<typeof buildSkuMap>[0]);
  const match = skuMap.get('ur-001');
  assert.ok(match);
  assert.equal(match.inventoryTracked, false);
  assert.equal(match.inventoryQuantity, 0);
});

// ---------------------------------------------------------------------------
// S2.12 stale remote media id self-heal helpers
// ---------------------------------------------------------------------------
test('S2.12: mediaIdKey extracts the trailing numeric from gid or plain ids', () => {
  assert.equal(mediaIdKey('gid://shopify/MediaImage/123456789'), '123456789');
  assert.equal(mediaIdKey('123456789'), '123456789');
  assert.equal(mediaIdKey(null), null);
  assert.equal(mediaIdKey(undefined), null);
});

test('S2.12: parseStaleMediaIds matches the Shopify missing-media error (single/multiple)', () => {
  assert.deepEqual(parseStaleMediaIds('Media ids [32942490288197] do not exist'), ['32942490288197']);
  assert.deepEqual(parseStaleMediaIds('Media ids [1, 2] do not exist'), ['1', '2']);
  assert.deepEqual(parseStaleMediaIds('Media id [7] does not exist'), ['7']);
  assert.deepEqual(parseStaleMediaIds('some other error'), []);
});

test('S2.12: buildRecoveryFiles recreates stale rows from source and keeps healthy ids', () => {
  const rows = [
    { src: 'https://cdn.shopify.com/p/a.jpg', alt: 'a', shopify_media_id: 'gid://shopify/MediaImage/111', sync_status: 'synced' },
    { src: 'https://cdn.shopify.com/p/b.jpg', alt: 'b', shopify_media_id: 'gid://shopify/MediaImage/99999999999999', sync_status: 'synced' },
    { src: 'https://cdn.shopify.com/p/c.jpg', alt: 'c', shopify_media_id: 'gid://shopify/MediaImage/333', sync_status: 'synced' },
  ];
  const files = buildRecoveryFiles(rows, ['99999999999999']);
  assert.equal(files[0]?.id, 'gid://shopify/MediaImage/111', 'healthy row keeps its id for in-place update');
  assert.equal(files[1]?.originalSource, 'https://cdn.shopify.com/p/b.jpg', 'stale row is recreated from stored src');
  assert.equal('id' in (files[1] ?? {}), false, 'id and originalSource are never combined');
  assert.equal(files[2]?.id, 'gid://shopify/MediaImage/333');
});

test('S2.12: buildRecoveryFiles keeps the gid path for pending rows and recreates stale pending rows from the src', () => {
  const rows = [
    { src: 'https://cdn.shopify.com/p/x.jpg', alt: 'x', shopify_media_id: 'gid://shopify/MediaImage/555', sync_status: 'pending' },
    { src: 'https://cdn.shopify.com/p/y.jpg', alt: 'y', shopify_media_id: 'gid://shopify/MediaImage/666', sync_status: 'pending' },
  ];
  const files = buildRecoveryFiles(rows, ['666']);
  assert.equal(files[0]?.id, 'gid://shopify/MediaImage/555', 'healthy pending row attaches its existing Shopify file by id');
  assert.equal(files[1]?.originalSource, 'https://cdn.shopify.com/p/y.jpg', 'stale pending gid falls back to the stored src');
});

// ---------------------------------------------------------------------------
// S2.12 no-op fast-path metafield comparison
// ---------------------------------------------------------------------------
test('S2.12: metafieldsInSync matches by exact string for text metafields', () => {
  const desired = [
    { type: 'single_line_text_field', key: 'purity', value: '92.5' },
    { type: 'single_line_text_field', key: 'making_charge_note', value: 'Making charge included' },
  ];
  const existing = new Map([
    ['purity', '92.5'],
    ['making_charge_note', 'Making charge included'],
  ]);
  assert.equal(metafieldsInSync(desired, existing), true);
});

test('S2.12: metafieldsInSync tolerates Shopify decimal normalization on number_decimal', () => {
  const desired = [
    { type: 'number_decimal', key: 'gross_weight', value: '20' },
    { type: 'number_decimal', key: 'net_weight', value: '18' },
  ];
  assert.equal(metafieldsInSync(desired, new Map([['gross_weight', '20.0'], ['net_weight', '18.0']])), true, '"20" vs "20.0" is numerically equal');
  assert.equal(metafieldsInSync(desired, new Map([['gross_weight', '20.5'], ['net_weight', '18.0']])), false, 'a genuine numeric difference still needs a push');
});

test('S2.12: metafieldsInSync misses when a required metafield is absent on Shopify', () => {
  const desired = [{ type: 'number_decimal', key: 'stone_weight', value: '0' }];
  assert.equal(metafieldsInSync(desired, new Map()), false, 'missing key means out of sync');
});

test('S2.12: metafieldsInSync treats null/undefined desired values as never in sync so nothing is skipped', () => {
  const desired = [{ type: 'single_line_text_field', key: 'hallmark', value: null }];
  assert.equal(metafieldsInSync(desired, new Map()), false);
});