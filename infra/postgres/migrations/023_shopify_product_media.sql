-- ---------------------------------------------------------------------------
-- 023_shopify_product_media.sql
--
-- S2 storefront product media:
--   * products.seo_title / seo_description / image_url  (additive, nullable)
--   * media_uploads  - upload lifecycle tracking (pending -> committed/abandoned)
--   * product_media  - authoritative storefront media rows (position 0 = primary)
--
-- Design invariants (Architectural Decisions 4, 5, 6):
--   * product_media is THE authoritative source for all media state.
--   * products.image_url is a denormalized convenience cache of the position-0
--     src, maintained ONLY by media mutations and reconciliation - never by the
--     product form directly.
--   * Max 10 images per product is APPLICATION-LEVEL, enforced inside the
--     product-row FOR UPDATE transaction. There is deliberately NO
--     CHECK(position BETWEEN 0 AND 9) - the cap is a business rule, not a
--     schema rule (plan review correction 1).
--   * UNIQUE(product_id, position) is the hard DB guard against duplicate
--     positions; ordering is always contiguous 0..N-1 via row_number
--     renormalization after delete/reorder.
--
-- Additive and safe: only creates missing columns/tables/indexes (IF NOT
-- EXISTS). Rollback = DROP the two new tables + the three new columns.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 1. products - SEO + image_url cache columns (nullable, additive)
-- ---------------------------------------------------------------------------
ALTER TABLE products ADD COLUMN IF NOT EXISTS seo_title text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS seo_description text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS image_url text;

-- ---------------------------------------------------------------------------
-- 2. media_uploads - upload lifecycle tracking
--    status: 'pending' -> 'committed' (DB+storage persisted) | 'abandoned'
--    (validation/processing failure; orphan storage deletes are DB-aware, see
--    cleanup job - there is NO generic age-based deletion policy).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS media_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid REFERENCES products(id) ON DELETE CASCADE,
  ref_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  committed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_media_uploads_status
  ON media_uploads (status, created_at);

-- ---------------------------------------------------------------------------
-- 3. product_media - authoritative storefront media
--    position 0 = primary. UNIQUE(product_id, position) enforces one row per
--    slot; contiguous 0..N-1 is maintained by the application under the
--    product-row lock. No CHECK on position range (app-level max 10).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS product_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  upload_id uuid REFERENCES media_uploads(id) ON DELETE SET NULL,
  src text NOT NULL,
  alt text,
  media_content_type text NOT NULL DEFAULT 'IMAGE',
  position integer NOT NULL DEFAULT 0,
  width integer,
  height integer,
  file_size bigint,
  filename text,
  thumb_url text,
  card_url text,
  large_url text,
  shopify_media_id text,
  sync_status text NOT NULL DEFAULT 'pending',
  synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_product_media_position UNIQUE (product_id, position)
);

CREATE INDEX IF NOT EXISTS idx_product_media_product
  ON product_media (product_id);

CREATE INDEX IF NOT EXISTS idx_product_media_position
  ON product_media (product_id, position);