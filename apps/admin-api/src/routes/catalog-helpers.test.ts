import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugifyHandle, normalizeTags, productHandleExists } from './catalog.js';

// ---------------------------------------------------------------------------
// slugifyHandle
// ---------------------------------------------------------------------------
test('slugifyHandle lowercases and joins runs of unsafe characters', () => {
  assert.equal(slugifyHandle('Gold Chain'), 'gold-chain');
  assert.equal(slugifyHandle('  ANTique  Bangle  '), 'antique-bangle');
  assert.equal(slugifyHandle('Ring_Set'), 'ring-set');
});

test('slugifyHandle strips leading and trailing separators', () => {
  assert.equal(slugifyHandle('--Hello--'), 'hello');
  assert.equal(slugifyHandle('-A-'), 'a');
});

test('slugifyHandle falls back to "product" for empty input', () => {
  assert.equal(slugifyHandle(''), 'product');
  assert.equal(slugifyHandle('   '), 'product');
  assert.equal(slugifyHandle('!!!'), 'product');
});

test('slugifyHandle preserves digits and single hyphens', () => {
  assert.equal(slugifyHandle('Necklace 18K'), 'necklace-18k');
  assert.equal(slugifyHandle('a-b-c'), 'a-b-c');
});

// ---------------------------------------------------------------------------
// normalizeTags
// ---------------------------------------------------------------------------
test('normalizeTags trims, drops empties and dedupes case-sensitively', () => {
  assert.deepEqual(normalizeTags([' Gold ', 'gold', '  ', 'silver', 'Gold']), ['Gold', 'gold', 'silver']);
});

test('normalizeTags returns [] for non-array input', () => {
  assert.deepEqual(normalizeTags(undefined), []);
  assert.deepEqual(normalizeTags(null), []);
  assert.deepEqual(normalizeTags('gold'), []);
  assert.deepEqual(normalizeTags({}), []);
});

test('normalizeTags skips non-string entries', () => {
  assert.deepEqual(normalizeTags(['gold', 42, true, { x: 1 }, 'silver']), ['gold', 'silver']);
});

// ---------------------------------------------------------------------------
// productHandleExists
// ---------------------------------------------------------------------------
function dbReturning(rows: unknown[]) {
  return {
    query: async (_text: string, _params?: unknown[]) => ({ rows }),
  };
}

test('productHandleExists returns true when a matching row exists', async () => {
  assert.equal(await productHandleExists(dbReturning([{ id: 'x' }]), 'gold-chain'), true);
});

test('productHandleExists returns false when no row exists', async () => {
  assert.equal(await productHandleExists(dbReturning([]), 'gold-chain'), false);
});

test('productHandleExists excludes the current product on update', async () => {
  let sawExcludeId: unknown = undefined;
  const db = {
    query: async (_text: string, params?: unknown[]) => {
      sawExcludeId = params?.[1];
      return { rows: [] };
    },
  };
  await productHandleExists(db as never, 'gold-chain', 'prod-1');
  assert.equal(sawExcludeId, 'prod-1', 'the excludeId must be passed so self-handles are allowed on update');
});