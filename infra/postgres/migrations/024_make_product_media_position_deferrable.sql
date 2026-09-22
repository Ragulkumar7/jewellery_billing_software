-- ---------------------------------------------------------------------------
-- 024_make_product_media_position_deferrable.sql
--
-- S2 media verification fix: reorderProductMedia swaps media positions in a
-- single `UPDATE ... FROM unnest(...)` statement. Under an immediately-checked
-- UNIQUE(product_id, position), ANY permutation where a row moves into a slot
-- still occupied mid-statement fails with 23505 (unique_violation) on a real
-- PostgreSQL server -- the in-memory mocks used by unit tests never enforced
-- the constraint, so the defect only surfaced during local E2E verification.
--
-- Fix: make the constraint DEFERRABLE INITIALLY DEFERRED. Deferring the
-- uniqueness check to commit time lets the single-statement position swap
-- succeed while still guaranteeing one row per slot at commit.
--
-- Note: the app enforces a contiguous 0..N-1 ordering and position 0 = primary
-- under a product-row FOR UPDATE lock, so transient non-unique positions inside
-- a transaction are never observable by other transactions (the product row
-- lock serializes writers). Deferral is therefore safe for this workload.
--
-- ALTER TABLE ... ADD CONSTRAINT rebuilds the table (ACCESS EXCLUSIVE lock);
-- the table is small (per-product media rows). Reversible via DROP + re-ADD.
-- ---------------------------------------------------------------------------

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE c.conname = 'uq_product_media_position'
      AND t.relname = 'product_media'
      AND n.nspname = 'public'
  ) THEN
    ALTER TABLE product_media DROP CONSTRAINT uq_product_media_position;
  END IF;
END $$;

ALTER TABLE product_media
  ADD CONSTRAINT uq_product_media_position
  UNIQUE (product_id, position)
  DEFERRABLE INITIALLY DEFERRED;