-- ---------------------------------------------------------------------------
-- 028_product_barcodes.sql
--
-- Batch 12A — internal product barcodes.
--
-- AUDIT RESULT (this migration is driven by the inspected schema, not assumed):
--   * The sellable SKU IS the `products` row. There is no product_variants /
--     product_skus table anywhere in 001-027, and one product == one variant is
--     how the whole system already works: `products.sku` is NOT NULL UNIQUE,
--     `stock_movements.product_id` references it, `invoice_items.product_id`
--     references it, and Shopify productSet pushes exactly one variant per
--     product. So the barcode attaches to `products`, which is already the
--     SKU/variant level.
--   * `products.barcode text UNIQUE` ALREADY EXISTS (001 line 45) together with
--     its `products_barcode_key` unique btree index. Therefore NO column and NO
--     index is created here: exact-barcode lookup is already an index seek, and
--     the spec's "unique constraint/index" and "indexed exact lookup"
--     requirements are already satisfied by the applied schema.
--
-- This migration adds only what is genuinely missing:
--
--   A. `product_barcode_seq` — the database-backed atomic allocator for
--      internally generated barcodes. Barcode values are server-authoritative
--      and must be unique under concurrent product creation, so allocation is a
--      PostgreSQL sequence (nextval) and never `SELECT MAX(barcode) + 1` and
--      never application memory. This mirrors the numbering sequences 001
--      already creates (sales_invoice_number_seq, po_number_seq, ...).
--      START 1 is safe: generated values are `OPL` + 9 zero-padded digits, and
--      no legacy barcode begins with `OPL`, so the sequence can never collide
--      with a pre-existing manually assigned value. nextval is deliberately
--      non-transactional: a rolled-back insert burns its number rather than
--      handing it out twice, so a barcode is never silently reused.
--
--   B. `products_barcode_format_check` — the last line of defense against any
--      non-API writer (Shopify import, a seed script, psql). The API validates
--      in barcode.ts; this makes the invariant real at rest:
--        * NULL is allowed (products that have not been allocated a barcode yet)
--        * no leading/trailing whitespace (barcode = btrim(barcode))
--        * 1..32 characters (generated values are exactly 12)
--        * uppercase A-Z and 0-9 only, so no whitespace, no control
--          characters, no lowercase, and no punctuation can reach a label or a
--          scanner
--      A-Z0-9 is deliberately wider than the generated `OPL000000001` format so
--      the business can still record a legitimately assigned external barcode
--      in the same column; the narrower generated namespace is reserved
--      server-side in barcode.ts, not by this constraint.
--
--   C. Normalize the ONE pre-existing degenerate value to NULL. Catalog audit
--      found a single row with barcode = '' (an archived, Inactive
--      SHOPIFY-8225191362629-45541096915013 import artifact). An empty string
--      is not a barcode — it can never be scanned, and it is a distinct
--      non-NULL value that defeats "barcode is null means not allocated yet".
--      '' -> NULL is the only value change in this migration: it is not a
--      destructive operation (the product row, its SKU, stock and every
--      financial reference are untouched), and it makes the format check
--      VALIDATABLE against the existing catalog. The other 6 non-null barcodes
--      ('100', '101', '103', '104', '109', '999') all satisfy the check and are
--      preserved verbatim.
--
-- Everything here is additive. No column is dropped or retyped, no existing
-- product is modified other than the '' normalization above, and no existing
-- migration is touched. Re-running the statements is safe: the sequence is
-- CREATE ... IF NOT EXISTS and the check is added only when absent.
-- ---------------------------------------------------------------------------

-- ---------- A: atomic barcode allocator ----------
CREATE SEQUENCE IF NOT EXISTS product_barcode_seq AS bigint START 1 INCREMENT 1 MINVALUE 1 NO CYCLE;

-- ---------- C: normalize the single empty-string barcode (must precede B) ----------
-- Guarded so the statement is a no-op on a catalog that never had the artifact.
UPDATE products SET barcode = NULL WHERE barcode IS NOT NULL AND btrim(barcode) = '';

-- ---------- B: barcode format invariant ----------
-- Added only when absent so re-running 028 cannot raise "constraint already
-- exists". A DO block is required because Postgres has no
-- `ADD CONSTRAINT ... IF NOT EXISTS`.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_barcode_format_check'
  ) THEN
    ALTER TABLE products ADD CONSTRAINT products_barcode_format_check CHECK (
      barcode IS NULL
      OR (
        barcode = btrim(barcode)
        AND char_length(barcode) BETWEEN 1 AND 32
        AND barcode ~ '^[A-Z0-9]+$'
      )
    );
  END IF;
END
$$;
