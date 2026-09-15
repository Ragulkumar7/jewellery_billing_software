-- 022_shopify_product_enhancement.sql
-- S1: Shopify Product Core - additive storefront fields + normalized collections
-- ADDITIVE ONLY. Preserves products.collection. No existing data mutation.
-- Historical financial/inventory/ledger data is untouched by this migration.

-- ---------------------------------------------------------------------------
-- 1. Additive storefront + ERP-extension columns on products (all nullable /
--    defaulted, no rewrite of existing rows, no fabricated backfill values).
-- ---------------------------------------------------------------------------
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS compare_at_price numeric(14,2)
      CHECK (compare_at_price IS NULL OR compare_at_price > 0),
  ADD COLUMN IF NOT EXISTS vendor text,
  ADD COLUMN IF NOT EXISTS product_type text,
  ADD COLUMN IF NOT EXISTS handle text,
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT ARRAY[]::text[];

-- Unique handle across the products table (only when a handle is supplied).
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_handle_unique
  ON products (handle) WHERE handle IS NOT NULL;

-- Small partial index for looking up a product by handle during sync.
CREATE INDEX IF NOT EXISTS idx_products_handle_lookup
  ON products (handle) WHERE handle IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Normalized collection model (additive; does NOT drop products.collection).
--    ERP jewellery collections remain ERP-Owned and are the source of truth for
--    Shopify collection membership. No invented IDs; IDs are generated only for
--    distinct existing collection strings (see backfill below).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS product_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  handle text,
  shopify_collection_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_collections_name_unique UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS product_collection_items (
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  collection_id uuid NOT NULL REFERENCES product_collections(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, collection_id)
);

CREATE INDEX IF NOT EXISTS idx_product_collection_items_collection
  ON product_collection_items (collection_id);

CREATE INDEX IF NOT EXISTS idx_product_collections_handle
  ON product_collections (handle) WHERE handle IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 3. Backfill: normalize EXISTING free-text collection values into the new
--    normalized model. Uses ONLY distinct, non-empty collection strings already
--    present; associates existing products with their own collection value.
--    Idempotent (ON CONFLICT DO NOTHING). products.collection is PRESERVED.
--    Products with NULL/empty collection are NOT assigned any membership.
-- ---------------------------------------------------------------------------
INSERT INTO product_collections (name)
SELECT DISTINCT collection
  FROM products
 WHERE collection IS NOT NULL AND btrim(collection) <> ''
ON CONFLICT (name) DO NOTHING;

INSERT INTO product_collection_items (product_id, collection_id)
SELECT p.id, c.id
  FROM products p
  JOIN product_collections c ON c.name = p.collection
 WHERE p.collection IS NOT NULL AND btrim(p.collection) <> ''
ON CONFLICT (product_id, collection_id) DO NOTHING;
