import { badRequest, notFound } from '../middleware/http-error.js';
import { createPendingUpload, markUploadAbandoned, markUploadCommitted, type NormalizedImage } from './media.js';

export const MAX_PRODUCT_IMAGES = 10;

export type ProductMediaRow = {
  id: string;
  product_id: string;
  upload_id: string | null;
  src: string;
  alt: string | null;
  media_content_type: string;
  position: number;
  width: number | null;
  height: number | null;
  file_size: number | null;
  filename: string | null;
  thumb_url: string | null;
  card_url: string | null;
  large_url: string | null;
  shopify_media_id: string | null;
  sync_status: string;
  synced_at: string | null;
  created_at: string;
};

// Query-only DB handle (pool or txn client). Transactions additionally
// expose begin/commit/rollback; helpers that require row-lock invariants take
// MediaTxn so callers cannot run them in autocommit by accident.
export type MediaDb = {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
};

// Transaction-capable DB handle (pg PoolClient shape). Routes pass the pool
// client; tests pass an in-memory stand-in so the lock/count/insert ordering
// can be proven without a live database.
export type MediaTxn = MediaDb & {
  begin: () => Promise<void>;
  commit: () => Promise<void>;
  rollback: () => Promise<void>;
};

// The single external dependency of the upload path: a Shopify-hosted image
// uploader. upload runs stagedUploadsCreate → PUT → fileCreate → READY poll
// and returns the MediaImage gid plus its CDN URL. Rows store src=CDN URL and
// shopify_media_id=gid; thumb/card/large are served by Shopify, never stored.
export type ShopifyMediaPort = {
  upload: (input: { buffer: Buffer; filename: string; contentType: string; alt: string }) => Promise<{ shopifyMediaId: string; src: string }>;
};

// Every media mutation takes the product row lock FIRST (plan §3.2): the
// lock serializes concurrent uploads/deletes/reorders on the same product so
// the position space stays contiguous and the 10-image cap is race proof.
export async function lockProductRow(db: MediaTxn, productId: string): Promise<boolean> {
  const { rows } = await db.query('select id from products where id = $1 for update', [productId]);
  return rows.length > 0;
}

export async function countProductMedia(db: MediaTxn, productId: string): Promise<number> {
  const { rows } = await db.query('select count(*)::int as count from product_media where product_id = $1', [productId]);
  return (rows[0] as { count: number }).count;
}

export async function insertProductMediaRow(
  db: MediaTxn,
  input: {
    productId: string;
    uploadId: string;
    src: string;
    shopifyMediaId: string;
    alt: string;
    mediaContentType: string;
    width: number;
    height: number;
    fileSize: number;
    filename: string;
  },
): Promise<ProductMediaRow> {
  const { rows } = await db.query(
    `insert into product_media (product_id, upload_id, src, alt, media_content_type, position, width, height, file_size, filename, shopify_media_id, sync_status)
     values ($1, $2, $3, $4, $5,
       (select coalesce(max(position) + 1, 0) from product_media where product_id = $1),
       $6, $7, $8, $9, $10, 'pending')
     returning *`,
    [
      input.productId, input.uploadId, input.src, input.alt, input.mediaContentType,
      input.width, input.height, input.fileSize, input.filename, input.shopifyMediaId,
    ],
  );
  return rows[0] as ProductMediaRow;
}

// products.image_url is a denormalized cache of the position-0 src. This
// single refresh keeps it correct after upload/delete/reorder (NULL when the
// gallery is empty) — the "image_url repair" SQL the tests must exercise.
export async function refreshProductImageUrl(db: MediaTxn, productId: string): Promise<void> {
  await db.query(
    `update products set image_url = (select src from product_media where product_id = $1 and position = 0) where id = $1`,
    [productId],
  );
}

export async function deleteProductMediaRow(db: MediaTxn, productId: string, mediaId: string): Promise<ProductMediaRow | null> {
  const { rows } = await db.query('delete from product_media where id = $1 and product_id = $2 returning *', [mediaId, productId]);
  return (rows[0] as ProductMediaRow | undefined) ?? null;
}

// Renumbers positions to contiguous 0..N-1 after a delete (row_number - 1).
export async function renormalizeMediaPositions(db: MediaTxn, productId: string): Promise<void> {
  await db.query(
    `with ranked as (
       select id, row_number() over (order by position) - 1 as new_position
       from product_media where product_id = $1
     )
     update product_media set position = ranked.new_position
     from ranked
     where product_media.id = ranked.id`,
    [productId],
  );
}

// Single-statement position rewrite: every row's position is set in one
// UPDATE ... FROM unnest, so UNIQUE(product_id, position) is never violated
// transiently (no intermediate swap collisions).
export async function reorderMediaPositions(db: MediaTxn, productId: string, orderedIds: string[]): Promise<void> {
  const positions = orderedIds.map((_, index) => index);
  await db.query(
    `update product_media
     set position = r.new_position
     from unnest($2::uuid[], $3::int[]) as r(id, new_position)
     where product_media.id = r.id and product_media.product_id = $1`,
    [productId, orderedIds, positions],
  );
}

export async function updateMediaAlt(db: MediaTxn, productId: string, mediaId: string, alt: string): Promise<ProductMediaRow | null> {
  const { rows } = await db.query(
    `update product_media set alt = $1, sync_status = 'pending', synced_at = null
     where id = $2 and product_id = $3 returning *`,
    [alt, mediaId, productId],
  );
  return (rows[0] as ProductMediaRow | undefined) ?? null;
}

export async function listProductMedia(db: MediaDb, productId: string, withPrimary = true): Promise<Array<ProductMediaRow & { primary?: boolean }>> {
  const { rows } = await db.query('select * from product_media where product_id = $1 order by position asc', [productId]);
  const list = rows as Array<ProductMediaRow & { primary?: boolean }>;
  if (withPrimary) for (const row of list) row.primary = row.position === 0;
  return list;
}

// ORCHESTRATORS ---------------------------------------------------------------

// Upload pipeline (plan §5): fast-fail count guard → one Shopify-hosted upload
// (stagedUploadsCreate → PUT → fileCreate → READY poll) → pending media_uploads
// row (refKey = gid) → locked txn {count re-check under the lock, insert at
// max+1 with shopify_media_id + sync_status='pending', image_url refresh,
// committed}. Any failure marks the upload abandoned. Retry reuses the stored
// gid and never re-uploads bytes.
export async function uploadProductMedia(input: {
  db: MediaTxn;
  port: ShopifyMediaPort;
  productId: string;
  image: NormalizedImage;
  alt: string;
  filename: string;
}): Promise<ProductMediaRow> {
  const { db, port, productId, image, alt, filename } = input;
  // Fast-fail before staging a Shopify file: an already-full product must not
  // orphan an uploaded image. The authoritative guard re-runs under the lock.
  if ((await countProductMedia(db, productId)) >= MAX_PRODUCT_IMAGES) {
    throw badRequest(`A product can have at most ${MAX_PRODUCT_IMAGES} images`);
  }
  const uploaded = await port.upload({ buffer: image.buffer, filename, contentType: image.contentType, alt });
  const uploadId = await createPendingUpload(db, { productId, refKey: uploaded.shopifyMediaId });
  try {
    await db.begin();
    try {
      if (!(await lockProductRow(db, productId))) throw notFound('Product not found');
      const count = await countProductMedia(db, productId);
      if (count >= MAX_PRODUCT_IMAGES) throw badRequest(`A product can have at most ${MAX_PRODUCT_IMAGES} images`);
      const row = await insertProductMediaRow(db, {
        productId,
        uploadId,
        src: uploaded.src,
        shopifyMediaId: uploaded.shopifyMediaId,
        alt,
        mediaContentType: 'IMAGE',
        width: image.width,
        height: image.height,
        fileSize: image.fileSize,
        filename,
      });
      await refreshProductImageUrl(db, productId);
      await markUploadCommitted(db, uploadId);
      await db.commit();
      return row;
    } catch (error) {
      await db.rollback().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    await markUploadAbandoned(db, uploadId).catch(() => undefined);
    throw error;
  }
}

// Delete pipeline: locked txn {delete row, contiguous renumber, image_url
// refresh}. The Shopify file is intentionally left in place — the CDN URL is
// harmless and retry/recovery reuses the gid if the row is ever re-created.
export async function deleteProductMedia(input: {
  db: MediaTxn;
  productId: string;
  mediaId: string;
}): Promise<ProductMediaRow> {
  const { db, productId, mediaId } = input;
  await db.begin();
  try {
    if (!(await lockProductRow(db, productId))) throw notFound('Product not found');
    const row = await deleteProductMediaRow(db, productId, mediaId);
    if (!row) throw notFound('Media not found');
    await renormalizeMediaPositions(db, productId);
    await refreshProductImageUrl(db, productId);
    await db.commit();
    return row;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  }
}

// Reorder pipeline: locked txn, payload must be a permutation of the current
// media ids, single-statement unnest rewrite, image_url refresh.
export async function reorderProductMedia(input: {
  db: MediaTxn;
  productId: string;
  orderedIds: string[];
}): Promise<Array<ProductMediaRow & { primary?: boolean }>> {
  const { db, productId, orderedIds } = input;
  await db.begin();
  try {
    if (!(await lockProductRow(db, productId))) throw notFound('Product not found');
    const existing = (await listProductMedia(db, productId, false)).map((row) => row.id);
    const unique = [...new Set(orderedIds)];
    if (unique.length !== orderedIds.length) throw badRequest('Reorder payload contains duplicate media ids');
    if (existing.length !== unique.length || existing.some((id) => !unique.includes(id))) {
      throw badRequest('Reorder payload must contain every media id of the product exactly once');
    }
    await reorderMediaPositions(db, productId, unique);
    await refreshProductImageUrl(db, productId);
    const rows = await listProductMedia(db, productId, true);
    await db.commit();
    return rows;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  }
}

export async function updateProductMediaAlt(input: {
  db: MediaTxn;
  productId: string;
  mediaId: string;
  alt: string;
}): Promise<ProductMediaRow> {
  const { db, productId, mediaId, alt } = input;
  await db.begin();
  try {
    if (!(await lockProductRow(db, productId))) throw notFound('Product not found');
    const row = await updateMediaAlt(db, productId, mediaId, alt);
    if (!row) throw notFound('Media not found');
    await db.commit();
    return row;
  } catch (error) {
    await db.rollback().catch(() => undefined);
    throw error;
  }
}