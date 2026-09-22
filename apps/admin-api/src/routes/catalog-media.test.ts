import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError } from '../middleware/http-error.js';
import { type NormalizedImage } from '../services/media.js';
import {
  MAX_PRODUCT_IMAGES,
  deleteProductMedia,
  listProductMedia,
  reorderProductMedia,
  updateProductMediaAlt,
  uploadProductMedia,
  type ShopifyMediaPort,
  type MediaTxn,
  type ProductMediaRow,
} from '../services/product-media.js';

const catalogSource = readFileSync(join(import.meta.dirname, 'catalog.ts'), 'utf-8');
const mediaSection = catalogSource.slice(catalogSource.indexOf('// ---- Product media (S2.3)'));

// ---------------------------------------------------------------------------
// In-memory MediaTxn stand-in
//
// The product-media orchestrators expect begin/commit/rollback plus SQL. This
// fake shares one store + one async lock across instances, so two concurrent
// uploads on a 9-image product behave exactly like two pg clients contending
// for the same product row FOR UPDATE: exactly one may hold the lock between
// begin and commit/rollback, and count->insert become atomic.
// ---------------------------------------------------------------------------

type UploadRow = { id: string; product_id: string; ref_key: string; status: string };

class MediaStore {
  products = new Map<string, string | null>();
  rows: ProductMediaRow[] = [];
  uploads: UploadRow[] = [];
  private tail: Promise<void> = Promise.resolve();

  lock(): Promise<() => void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prev = this.tail;
    this.tail = prev.then(() => gate);
    return prev.then(() => release);
  }

  apply(text: string, params: unknown[]): { rows: unknown[] } {
    if (text.includes('for update')) {
      const pid = params[0];
      return { rows: this.products.has(String(pid)) ? [{ id: String(pid) }] : [] };
    }
    if (text.includes('count(*)::int')) {
      const pid = params[0];
      const count = this.rows.filter((r) => r.product_id === pid).length;
      return { rows: [{ count }] };
    }
    if (text.includes('insert into product_media')) {
      const pid = String(params[0]);
      const position = this.rows.filter((r) => r.product_id === pid).reduce((max, r) => Math.max(max, r.position), -1) + 1;
      const row: ProductMediaRow = {
        id: randomUUID(),
        product_id: pid,
        upload_id: params[1] as string,
        src: params[2] as string,
        alt: params[3] as string,
        media_content_type: params[4] as string,
        position,
        width: params[5] as number,
        height: params[6] as number,
        file_size: params[7] as number,
        filename: params[8] as string,
        thumb_url: null,
        card_url: null,
        large_url: null,
        shopify_media_id: params[9] as string,
        sync_status: 'pending',
        synced_at: null,
        created_at: new Date().toISOString(),
      };
      this.rows.push(row);
      return { rows: [row] };
    }
    if (text.includes('update products set image_url')) {
      const pid = params[0];
      const sorted = this.rows.filter((r) => r.product_id === pid).sort((a, b) => a.position - b.position);
      this.products.set(String(pid), sorted[0]?.src ?? null);
      return { rows: [] };
    }
    if (text.includes('delete from product_media')) {
      const index = this.rows.findIndex((r) => r.id === params[0] && r.product_id === params[1]);
      if (index < 0) return { rows: [] };
      const [row] = this.rows.splice(index, 1);
      return { rows: row ? [row] : [] };
    }
    if (text.includes('unnest')) {
      const pid = String(params[0]);
      const ids = params[1] as string[];
      const positions = params[2] as number[];
      for (const [i, id] of ids.entries()) {
        const position = positions[i];
        const row = this.rows.find((r) => r.id === id && r.product_id === pid);
        if (row && position !== undefined) row.position = position;
      }
      return { rows: [] };
    }
    if (text.includes('ranked')) {
      const pid = params[0];
      this.rows
        .filter((r) => r.product_id === pid)
        .sort((a, b) => a.position - b.position)
        .forEach((r, i) => { r.position = i; });
      return { rows: [] };
    }
    if (text.includes('update product_media set alt')) {
      const row = this.rows.find((r) => r.id === params[1] && r.product_id === params[2]);
      if (!row) return { rows: [] };
      row.alt = params[0] as string;
      row.sync_status = 'pending';
      row.synced_at = null;
      return { rows: [row] };
    }
    if (text.includes('select * from product_media')) {
      const pid = params[0];
      return { rows: this.rows.filter((r) => r.product_id === pid).sort((a, b) => a.position - b.position) };
    }
    if (text.includes('insert into media_uploads')) {
      const id = `up-${this.uploads.length + 1}`;
      this.uploads.push({ id, product_id: params[0] as string, ref_key: params[1] as string, status: 'pending' });
      return { rows: [{ id }] };
    }
    if (text.includes('update media_uploads set status')) {
      const uploaded = this.uploads.find((u) => u.id === params[0]);
      if (uploaded) uploaded.status = text.includes("'committed'") ? 'committed' : 'abandoned';
      return { rows: [] };
    }
    throw new Error(`unexpected SQL in test fake: ${text}`);
  }
}

class FakeMediaDb implements MediaTxn {
  private lock: (() => void) | null = null;

  constructor(private readonly store: MediaStore) {}

  async begin(): Promise<void> {
    if (this.lock) return;
    this.lock = await this.store.lock();
  }
  async commit(): Promise<void> {
    this.lock?.();
    this.lock = null;
  }
  async rollback(): Promise<void> {
    this.lock?.();
    this.lock = null;
  }
  async query(text: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
    const reentrant = this.lock;
    const release = reentrant ?? (await this.store.lock());
    try {
      return await Promise.resolve(this.store.apply(text, params));
    } finally {
      if (!reentrant) release();
    }
  }
}

class FakeShopify implements ShopifyMediaPort {
  calls: Array<{ buffer: Buffer; filename: string; contentType: string; alt: string }> = [];

  constructor(private readonly sequence: number) {}

  async upload(input: { buffer: Buffer; filename: string; contentType: string; alt: string }): Promise<{ shopifyMediaId: string; src: string }> {
    this.calls.push(input);
    const n = this.sequence + this.calls.length;
    return { shopifyMediaId: `gid://shopify/MediaImage/${n}`, src: `https://cdn.shopify.com/p/${n}.jpg` };
  }
}

function fixtureImage(): NormalizedImage {
  return { buffer: Buffer.from('image-bytes'), contentType: 'image/jpeg', ext: 'jpg', width: 400, height: 300, fileSize: 11 };
}

function seedRow(productId: string, position: number, src: string | null = null): ProductMediaRow {
  return {
    id: randomUUID(),
    product_id: productId,
    upload_id: null,
    src: src ?? `https://cdn.shopify.com/seed/${position}/unused`,
    alt: null,
    media_content_type: 'IMAGE',
    position,
    width: 100,
    height: 100,
    file_size: 100,
    filename: 'seed',
    thumb_url: null,
    card_url: null,
    large_url: null,
    shopify_media_id: null,
    sync_status: 'pending',
    synced_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

// ---------------------------------------------------------------------------
// Upload pipeline
// ---------------------------------------------------------------------------
test('S2.3: upload calls Shopify once, inserts at max+1, commits the upload, refreshes image_url, stores gid + CDN src', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const shopify = new FakeShopify(1000);
  const productId = randomUUID();
  store.products.set(productId, null);
  store.rows.push(seedRow(productId, 0, 'https://cdn.shopify.com/primary.jpg'));

  const row = await uploadProductMedia({
    db, port: shopify, productId,
    image: fixtureImage(), alt: 'gold bangle', filename: 'photo.jpg',
  });

  assert.equal(row.position, 1, 'new image lands at max+1');
  assert.equal(row.sync_status, 'pending');
  assert.equal(row.alt, 'gold bangle');
  assert.equal(row.shopify_media_id, 'gid://shopify/MediaImage/1001');
  assert.equal(row.src, 'https://cdn.shopify.com/p/1001.jpg');
  assert.equal(store.products.get(productId), 'https://cdn.shopify.com/primary.jpg', 'image_url repair keeps position-0 src');
  assert.equal(store.uploads.length, 1);
  assert.equal(store.uploads[0]?.status, 'committed');
  assert.equal(store.uploads[0]?.ref_key, 'gid://shopify/MediaImage/1001', 'upload row references the gid');
  assert.equal(shopify.calls.length, 1, 'exactly one Shopify upload');
  assert.equal(shopify.calls[0]?.alt, 'gold bangle');
});

test('S2.3: upload on a full (10-image) product fails 400 before any upload or insert', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const shopify = new FakeShopify(1);
  const productId = randomUUID();
  store.products.set(productId, null);
  for (let i = 0; i < MAX_PRODUCT_IMAGES; i++) store.rows.push(seedRow(productId, i));

  const err = await uploadProductMedia({
    db, port: shopify, productId,
    image: fixtureImage(), alt: '', filename: 'x.jpg',
  }).then(() => null, (e: unknown) => e);

  assert.ok(err instanceof HttpError, 'expected HttpError');
  assert.equal(err.status, 400);
  assert.match(err.message, /at most 10 images/);
  assert.equal(store.rows.filter((r) => r.product_id === productId).length, MAX_PRODUCT_IMAGES, 'no 11th row');
  assert.equal(store.uploads.length, 0, 'no upload row when Shopify was never called');
  assert.equal(shopify.calls.length, 0, 'fast-fail guard runs before any Shopify upload');
});

test('S2.3: concurrent uploads on a 9-image product — exactly one succeeds, never 11 rows', async () => {
  const store = new MediaStore();
  const productId = randomUUID();
  store.products.set(productId, null);
  for (let i = 0; i < MAX_PRODUCT_IMAGES - 1; i++) store.rows.push(seedRow(productId, i));

  const shopifyA = new FakeShopify(1);
  const shopifyB = new FakeShopify(2);

  const [resultA, resultB] = await Promise.allSettled([
    uploadProductMedia({
      db: new FakeMediaDb(store), port: shopifyA, productId,
      image: fixtureImage(), alt: 'a', filename: 'a.jpg',
    }),
    uploadProductMedia({
      db: new FakeMediaDb(store), port: shopifyB, productId,
      image: fixtureImage(), alt: 'b', filename: 'b.jpg',
    }),
  ]);

  const reasons = [resultA, resultB].map((r) => (r.status === 'rejected' ? r.reason : null));
  const rejected = reasons.find((r) => r instanceof HttpError);
  assert.ok(rejected instanceof HttpError, 'the losing upload must fail 400');
  assert.equal(rejected.status, 400);
  assert.equal([resultA, resultB].filter((r) => r.status === 'fulfilled').length, 1, 'exactly one upload succeeds');
  assert.equal(store.rows.filter((r) => r.product_id === productId).length, MAX_PRODUCT_IMAGES, 'position space stays at 10, never 11');
  assert.equal(store.uploads.filter((u) => u.status === 'abandoned').length, 1, 'loser abandoned');
  assert.equal(shopifyA.calls.length, 1, 'both instances upload before the serialized txn decides');
  assert.equal(shopifyB.calls.length, 1);
});

test('S2.3: upload on an unknown product fails 404 with rollback + abandoned upload', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const shopify = new FakeShopify(1);
  const productId = randomUUID();

  const err = await uploadProductMedia({
    db, port: shopify, productId,
    image: fixtureImage(), alt: '', filename: 'x.jpg',
  }).then(() => null, (e: unknown) => e);

  assert.ok(err instanceof HttpError);
  assert.equal(err.status, 404);
  assert.equal(store.rows.length, 0);
  assert.equal(store.uploads[0]?.status, 'abandoned');
  assert.equal(shopify.calls.length, 1, 'upload happened but the row was not kept');
});

// ---------------------------------------------------------------------------
// Delete pipeline (DB-only — the Shopify file stays; sync supersedes it)
// ---------------------------------------------------------------------------
test('S2.3: delete renumbers remaining rows and repairs image_url to the new position-0 src', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();
  store.products.set(productId, 'https://cdn.shopify.com/first.jpg');
  const first = seedRow(productId, 0, 'https://cdn.shopify.com/first.jpg');
  const second = seedRow(productId, 1, 'https://cdn.shopify.com/second.jpg');
  const third = seedRow(productId, 2, 'https://cdn.shopify.com/third.jpg');
  store.rows.push(first, second, third);

  const deleted = await deleteProductMedia({ db, productId, mediaId: first.id });

  assert.equal(deleted.id, first.id);
  assert.equal(store.rows.length, 2);
  const remaining = store.rows.filter((r) => r.product_id === productId).sort((a, b) => a.position - b.position);
  assert.deepEqual(remaining.map((r) => r.id), [second.id, third.id]);
  assert.deepEqual(remaining.map((r) => r.position), [0, 1], 'contiguous renumber after delete');
  assert.equal(store.products.get(productId), 'https://cdn.shopify.com/second.jpg', 'image_url repair uses new position-0');
});

test('S2.3: delete of unknown product/media fails 404', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();

  const errProduct = await deleteProductMedia({ db, productId, mediaId: randomUUID() }).then(() => null, (e: unknown) => e);
  assert.ok(errProduct instanceof HttpError && errProduct.status === 404);

  store.products.set(productId, null);
  const row = seedRow(productId, 0);
  store.rows.push(row);
  const errMedia = await deleteProductMedia({ db, productId, mediaId: randomUUID() }).then(() => null, (e: unknown) => e);
  assert.ok(errMedia instanceof HttpError && errMedia.status === 404);
});

// ---------------------------------------------------------------------------
// Reorder + alt
// ---------------------------------------------------------------------------
test('S2.3: reorder applies the permutation, flags primary, and repairs image_url', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();
  store.products.set(productId, 'https://cdn.shopify.com/seed');
  const a = seedRow(productId, 0, 'https://cdn.shopify.com/a.jpg');
  const b = seedRow(productId, 1, 'https://cdn.shopify.com/b.jpg');
  const c = seedRow(productId, 2, 'https://cdn.shopify.com/c.jpg');
  store.rows.push(a, b, c);

  const rows = await reorderProductMedia({ db, productId, orderedIds: [c.id, a.id, b.id] });
  assert.deepEqual(rows.map((r) => ({ id: r.id, position: r.position, primary: r.primary })), [
    { id: c.id, position: 0, primary: true },
    { id: a.id, position: 1, primary: false },
    { id: b.id, position: 2, primary: false },
  ]);
  assert.equal(store.products.get(productId), 'https://cdn.shopify.com/c.jpg', 'image_url refresh after reorder');
});

test('S2.3: reorder rejects duplicate or incomplete permutations with 400', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();
  store.products.set(productId, null);
  const a = seedRow(productId, 0);
  const b = seedRow(productId, 1);
  store.rows.push(a, b);

  const dup = await reorderProductMedia({ db, productId, orderedIds: [a.id, a.id] }).then(() => null, (e: unknown) => e);
  assert.ok(dup instanceof HttpError && dup.status === 400);

  const missing = await reorderProductMedia({ db, productId, orderedIds: [a.id] }).then(() => null, (e: unknown) => e);
  assert.ok(missing instanceof HttpError && missing.status === 400);
});

test('S2.3: alt update sets sync_status pending and clears synced_at', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();
  store.products.set(productId, null);
  const row = seedRow(productId, 0);
  row.sync_status = 'synced';
  row.synced_at = '2026-01-01T00:00:00.000Z';
  store.rows.push(row);

  const updated = await updateProductMediaAlt({ db, productId, mediaId: row.id, alt: 'new alt' });
  assert.equal(updated.alt, 'new alt');
  assert.equal(updated.sync_status, 'pending');
  assert.equal(updated.synced_at, null);

  const err = await updateProductMediaAlt({ db, productId, mediaId: randomUUID(), alt: 'x' }).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof HttpError && err.status === 404);
});

test('S2.3: listProductMedia returns ordered rows with the position-0 primary flag', async () => {
  const store = new MediaStore();
  const db = new FakeMediaDb(store);
  const productId = randomUUID();
  const a = seedRow(productId, 0);
  const b = seedRow(productId, 1);
  store.rows.push(b, a);

  const rows = await listProductMedia(db, productId);
  assert.deepEqual(rows.map((r) => r.id), [a.id, b.id]);
  assert.equal(rows[0]?.primary, true);
  assert.equal(rows[1]?.primary, false);
});

// ---------------------------------------------------------------------------
// Route source guards — mirroring catalog-regression.test.ts
// ---------------------------------------------------------------------------
test('S2.3 guard: media routes carry authenticate, scopes, and the upload rate limiter', () => {
  assert.match(mediaSection, /catalogRouter\.post\("\/api\/products\/:id\/media", authenticate, requireScope\("inventory\.product\.edit"\), mediaUploadLimiter/);
  assert.match(mediaSection, /catalogRouter\.get\("\/api\/products\/:id\/media", authenticate, requireScope\("inventory\.product\.view"\)/);
  assert.match(mediaSection, /catalogRouter\.delete\("\/api\/products\/:id\/media\/:mediaId", authenticate, requireScope\("inventory\.product\.edit"\)/);
  assert.match(mediaSection, /catalogRouter\.patch\("\/api\/products\/:id\/media\/reorder", authenticate, requireScope\("inventory\.product\.edit"\)/);
  assert.match(mediaSection, /catalogRouter\.patch\("\/api\/products\/:id\/media\/:mediaId", authenticate, requireScope\("inventory\.product\.edit"\)/);
});

test('S2.3 guard: PATCH /media/reorder is registered before PATCH /media/:mediaId', () => {
  const reorderIdx = mediaSection.indexOf('catalogRouter.patch("/api/products/:id/media/reorder"');
  const mediaIdIdx = mediaSection.indexOf('catalogRouter.patch("/api/products/:id/media/:mediaId"');
  assert.ok(reorderIdx !== -1 && mediaIdIdx !== -1);
  assert.ok(reorderIdx < mediaIdIdx, 'reorder must bind before :mediaId swallows "reorder"');
});

test('S2.3 guard: busboy enforces a 1-file 10MB multipart upload with a 413 path', () => {
  assert.match(mediaSection, /limits: \{ files: 1, fileSize: MAX_MEDIA_BYTES/);
  assert.match(mediaSection, /Image exceeds the \$\{MAX_MEDIA_BYTES \/ \(1024 \* 1024\)\}MB upload limit/);
  assert.match(mediaSection, /bb\.on\("filesLimit", \(\) => reject\(new HttpError\(400/);
});

test('S2.3 guard: POST rejects a missing Shopify config with 503, never a raw upload', () => {
  assert.match(mediaSection, /"Shopify is not configured: set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN"/);
  assert.match(mediaSection, /No image file was uploaded/);
});

test('S2.3 guard: POST wires the Shopify port through a single uploadProductImage call', () => {
  assert.match(mediaSection, /createShopifyClient\(\{ storeDomain: env\.SHOPIFY_STORE_DOMAIN, accessToken: env\.SHOPIFY_ADMIN_ACCESS_TOKEN/);
  assert.match(mediaSection, /upload: \(\{ buffer, filename, contentType: mimeType, alt \}\) => uploadProductImage\(shopify/);
  assert.match(mediaSection, /normalizeImage\(\{ buffer: parsed\.file\.buffer, detected \}\);/);
});

test('S2.3 guard: DELETE is DB-only — it never touches storage keys or cleanup logic', () => {
  assert.match(mediaSection, /deleteProductMedia\(\{/);
  assert.doesNotMatch(mediaSection, /cleanupFailed/);
  assert.doesNotMatch(mediaSection, /left for reconciliation/);
});

test('S2.3 guard: media mutations use the transactional orchestration', () => {
  assert.match(mediaSection, /uploadProductMedia\(/);
  assert.match(mediaSection, /deleteProductMedia\(/);
  assert.match(mediaSection, /reorderProductMedia\(/);
  assert.match(mediaSection, /updateProductMediaAlt\(/);
  assert.match(mediaSection, /mediaTxn\(client\)/);
});