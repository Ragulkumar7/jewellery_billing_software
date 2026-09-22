import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  detectImageType,
  validateUpload,
  sanitizeFilename,
  sanitizeAlt,
  normalizeImage,
  DEFAULT_FILENAME,
  MAX_ALT_LENGTH,
  MAX_MEDIA_BYTES,
  createPendingUpload,
  markUploadCommitted,
  markUploadAbandoned,
} from './media.js';
import { HttpError } from '../middleware/http-error.js';

const PRODUCT_ID = '6c8f0d4a-2c1e-4c7d-9f2a-1f3b5d7e9a11';

function fakeJpeg(width = 1000, height = 800): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 120, g: 120, b: 120 } } }).jpeg().toBuffer();
}

// ---------------------------------------------------------------------------
// detectImageType / validateUpload (magic bytes, never filename/extension)
// ---------------------------------------------------------------------------

test('detectImageType identifies JPEG/PNG/WebP by content only', async () => {
  const jpeg = await fakeJpeg();
  assert.deepEqual(detectImageType(jpeg), { ext: 'jpg', mediaContentType: 'image/jpeg' });
  assert.deepEqual(detectImageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])), { ext: 'png', mediaContentType: 'image/png' });
  assert.deepEqual(detectImageType(Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'latin1')), { ext: 'webp', mediaContentType: 'image/webp' });
});

test('detectImageType returns null for non-image content', () => {
  assert.equal(detectImageType(Buffer.from('<html><body>x</body></html>')), null);
  assert.equal(detectImageType(Buffer.from('GIF89a\x01\x00\x01\x00')), null);
  assert.equal(detectImageType(Buffer.alloc(0)), null);
  assert.equal(detectImageType(Buffer.from('notanimage')), null);
});

test('validateUpload rejects payloads over 10MB with 413', async () => {
  const jpeg = await fakeJpeg();
  const oversized = Buffer.concat([jpeg, Buffer.alloc(MAX_MEDIA_BYTES + 1)]);
  assert.throws(() => validateUpload(oversized), (error: unknown) => error instanceof HttpError && error.status === 413);
});

test('validateUpload rejects non-jpeg/png/webp content via magic bytes (extension is never trusted)', () => {
  const gifRenamedJpg = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64)]);
  assert.throws(() => validateUpload(gifRenamedJpg), (error: unknown) => error instanceof HttpError && error.status === 400);
  assert.throws(() => validateUpload(Buffer.from('hello world, this is not an image')), (error: unknown) => error instanceof HttpError && error.status === 400);
});

test('validateUpload accepts real image content regardless of the client filename', async () => {
  const jpeg = await fakeJpeg();
  assert.deepEqual(validateUpload(jpeg), { ext: 'jpg', mediaContentType: 'image/jpeg' });
  const pngContent = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(128, 1)]);
  assert.deepEqual(validateUpload(pngContent), { ext: 'png', mediaContentType: 'image/png' });
});

// ---------------------------------------------------------------------------
// sanitizeFilename / sanitizeAlt
// ---------------------------------------------------------------------------

test('sanitizeFilename strips paths and control chars and caps length', () => {
  assert.equal(sanitizeFilename('../..\\evil.jpg'), 'evil.jpg');
  assert.equal(sanitizeFilename('a\u0000b.png'), 'ab.png');
  assert.equal(sanitizeFilename('   '), DEFAULT_FILENAME);
  assert.equal(sanitizeFilename(undefined), DEFAULT_FILENAME);
  assert.equal(sanitizeFilename('x'.repeat(500)).length, 120);
});

test('sanitizeAlt strips HTML tags, trims and caps at 255 chars', () => {
  assert.equal(sanitizeAlt('<b>Silver bangle</b>\n '), 'Silver bangle');
  assert.equal(sanitizeAlt('<script>alert(1)</script>Engraved necklace'), 'alert(1)Engraved necklace');
  assert.equal(sanitizeAlt(undefined), '');
  assert.equal(sanitizeAlt('x'.repeat(400)).length, MAX_ALT_LENGTH);
});

// ---------------------------------------------------------------------------
// normalizeImage (single Shopify-hosted buffer; no variants)
// ---------------------------------------------------------------------------

test('normalizeImage returns one buffer with content type, dimensions and size', async () => {
  const jpeg = await fakeJpeg(1000, 800);
  const detected = validateUpload(jpeg);
  const result = await normalizeImage({ buffer: jpeg, detected });

  assert.equal(result.contentType, 'image/jpeg');
  assert.equal(result.ext, 'jpg');
  assert.equal(result.width, 1000);
  assert.equal(result.height, 800);
  assert.equal(result.fileSize, result.buffer.byteLength);
  const reencoded = await sharp(result.buffer).metadata();
  assert.equal(reencoded.format, 'jpeg');
  assert.equal(reencoded.width, 1000);
  assert.equal(reencoded.height, 800);
});

test('normalizeImage keeps PNG and WebP as their own content types', async () => {
  const png = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#ccc' } }).png().toBuffer();
  const webp = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ccc' } }).webp().toBuffer();
  const pngResult = await normalizeImage({ buffer: png, detected: { ext: 'png', mediaContentType: 'image/png' } });
  const webpResult = await normalizeImage({ buffer: webp, detected: { ext: 'webp', mediaContentType: 'image/webp' } });
  assert.equal(pngResult.contentType, 'image/png');
  assert.equal(pngResult.ext, 'png');
  assert.equal(webpResult.contentType, 'image/webp');
  assert.equal(webpResult.ext, 'webp');
});

test('normalizeImage strips EXIF orientation metadata (auto-orient + no metadata passthrough)', async () => {
  const jpeg = await fakeJpeg(600, 400);
  const detected = validateUpload(jpeg);
  const result = await normalizeImage({ buffer: jpeg, detected });
  const meta = await sharp(result.buffer).metadata();
  assert.equal(meta.orientation, undefined, 'must not carry EXIF orientation');
  assert.equal(meta.width, 600, 'metadata still carries dimensions');
});

// ---------------------------------------------------------------------------
// media_uploads lifecycle (pending -> committed | abandoned)
// ---------------------------------------------------------------------------

function fakeDb() {
  const calls: { text: string; params: unknown[] }[] = [];
  const db = {
    query: async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      if (text.includes('returning id')) return { rows: [{ id: 'upload-1' }] };
      return { rows: [] };
    },
  };
  return { db, calls };
}

test('createPendingUpload inserts a pending row and returns its id', async () => {
  const { db, calls } = fakeDb();
  const id = await createPendingUpload(db, { productId: PRODUCT_ID, refKey: `products/${PRODUCT_ID}/abc.jpg` });
  assert.equal(id, 'upload-1');
  const call = calls[0];
  assert.ok(call);
  const { text, params } = call;
  assert.match(text, /insert into media_uploads/);
  assert.deepEqual(params, [PRODUCT_ID, `products/${PRODUCT_ID}/abc.jpg`]);
  assert.match(text, /'pending'/);
});

test('markUploadCommitted / markUploadAbandoned update status with timestamps', async () => {
  const { db, calls } = fakeDb();
  await markUploadCommitted(db, 'upload-1');
  await markUploadAbandoned(db, 'upload-1');
  const [committed, abandoned] = calls;
  assert.ok(committed);
  assert.ok(abandoned);
  assert.match(committed.text, /status = 'committed', committed_at = now\(\)/);
  assert.match(abandoned.text, /status = 'abandoned'/);
  assert.equal(committed.params[0], 'upload-1');
});