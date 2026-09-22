import sharp from 'sharp';
import { badRequest, HttpError } from '../middleware/http-error.js';

export const ALLOWED_IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const MAX_ALT_LENGTH = 255;
export const DEFAULT_FILENAME = 'image';
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;

export type DetectedImage = { ext: string; mediaContentType: string };

const JPEG_MAGIC: readonly number[] = [0xff, 0xd8, 0xff];
const PNG_MAGIC: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// Magic-byte sniffing only — the client filename, MIME and extension are never
// trusted. A GIF renamed to .jpg, an HTML payload, etc. is rejected here.
export function detectImageType(buffer: Buffer): DetectedImage | null {
  if (buffer.length >= 3 && JPEG_MAGIC.every((byte, index) => buffer[index] === byte)) {
    return { ext: 'jpg', mediaContentType: 'image/jpeg' };
  }
  if (buffer.length >= 8 && PNG_MAGIC.every((byte, index) => buffer[index] === byte)) {
    return { ext: 'png', mediaContentType: 'image/png' };
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: 'webp', mediaContentType: 'image/webp' };
  }
  return null;
}

// Throws 413 (oversized) or 400 (not a JPEG/PNG/WebP by content). The returned
// ext is derived from magic bytes, so inventory data never carries user input.
export function validateUpload(buffer: Buffer): DetectedImage {
  if (buffer.byteLength > MAX_MEDIA_BYTES) {
    throw new HttpError(413, `Image exceeds the ${MAX_MEDIA_BYTES / (1024 * 1024)}MB upload limit`);
  }
  const detected = detectImageType(buffer);
  if (!detected) throw badRequest('Unsupported image type. Only JPEG, PNG or WebP files are allowed.');
  return detected;
}

// Basename-only, control chars stripped, capped length. Metadata only — never
// used for storage keys.
export function sanitizeFilename(filename: string | undefined | null): string {
  const base = String(filename ?? '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!base) return DEFAULT_FILENAME;
  return base.length > 120 ? base.slice(0, 120) : base;
}

// Plain-text alt attribute. HTML tags are stripped, not escaped, so a
// "<b>xyz</b>" payload lands as "xyz" in the alt rather than rendering.
export function sanitizeAlt(alt: string | undefined | null): string {
  const plain = String(alt ?? '').replace(/<[^>]*>/g, '').trim();
  if (plain.length <= MAX_ALT_LENGTH) return plain;
  return plain.slice(0, MAX_ALT_LENGTH).trimEnd();
}

export type NormalizedImage = {
  buffer: Buffer;
  contentType: string;
  ext: string;
  width: number;
  height: number;
  fileSize: number;
};

function encode(original: DetectedImage, buffer: Buffer, quality = 92): Promise<{ buffer: Buffer; contentType: string; ext: string }> {
  if (original.mediaContentType === 'image/png') {
    return sharp(buffer).rotate().png({ compressionLevel: 9, palette: false }).toBuffer().then((out) => ({ buffer: out, contentType: 'image/png', ext: 'png' }));
  }
  if (original.mediaContentType === 'image/webp') {
    return sharp(buffer).rotate().webp({ quality }).toBuffer().then((out) => ({ buffer: out, contentType: 'image/webp', ext: 'webp' }));
  }
  return sharp(buffer).rotate().jpeg({ quality, mozjpeg: true }).toBuffer().then((out) => ({ buffer: out, contentType: 'image/jpeg', ext: 'jpg' }));
}

// Shopify-hosted flow: one normalized buffer per image. Auto-orients (EXIF
// orientation applied), strips all metadata (sharp default — EXIF/GPS never
// reach Shopify), and re-encodes so width/height/fileSize reflect the bytes
// actually uploaded. Variants are gone — Shopify serves thumb/card/large sizes
// from the single CDN source.
export async function normalizeImage(input: { buffer: Buffer; detected: DetectedImage }): Promise<NormalizedImage> {
  const out = await encode(input.detected, input.buffer);
  const info = await sharp(out.buffer).metadata();
  return {
    buffer: out.buffer,
    contentType: out.contentType,
    ext: out.ext,
    width: info.width ?? 0,
    height: info.height ?? 0,
    fileSize: out.buffer.byteLength,
  };
}

export type UploadQueryable = { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

// media_uploads lifecycle — pending row created after the Shopify file exists
// but before the product_media insert; marked committed only once the DB row
// persists, abandoned on any failure so the row set stays DB-aware.
export async function createPendingUpload(db: UploadQueryable, input: { productId: string; refKey: string }): Promise<string> {
  const { rows } = await db.query(
    `insert into media_uploads (product_id, ref_key, status) values ($1, $2, 'pending') returning id`,
    [input.productId, input.refKey],
  );
  return (rows[0] as { id: string }).id;
}

export async function markUploadCommitted(db: UploadQueryable, uploadId: string): Promise<void> {
  await db.query("update media_uploads set status = 'committed', committed_at = now() where id = $1", [uploadId]);
}

export async function markUploadAbandoned(db: UploadQueryable, uploadId: string): Promise<void> {
  await db.query("update media_uploads set status = 'abandoned' where id = $1", [uploadId]);
}