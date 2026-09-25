-- ---------------------------------------------------------------------------
-- 026_batch3_indexes.sql
--
-- Batch 3 transaction-integrity hardening: add indexes with explicit query
-- justification from the application code (no speculative indexes):
--
--   * idx_invoice_items_invoice  — invoice_items is read by invoice_id on every
--     detail/confirm/cancel/print/price-override/return path (sales.ts:352,
--     381, 513, 568, 592; returns.ts:171; reports.ts:58-89; catalog.ts:404,
--     414; customers.ts:272; accounts.ts:518). The FK has no index today, so
--     each lookup is a seq scan.
--
--   * idx_purchase_returns_supplier — purchases.ts:91 lists a supplier's
--     purchase returns by supplier_id.
--
--   * idx_purchase_returns_status — purchases.ts:619 filters the purchase
--     returns list by status.
--
--   * idx_ledger_entries_reference — the real-PG integration harness
--     (scripts/audit-db.ts) cross-checks payment<->ledger completeness by
--     reference on the write-only accounting journal; the ledger report itself
--     is derived from source tables and never reads this table (see
--     accounting-rules.ts), so this is the only reference lookup path.
--
-- All are CREATE INDEX IF NOT EXISTS: idempotent, non-destructive, and safe
-- to re-run. No backing data changes are made — this migration is additive.
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice ON invoice_items (invoice_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_supplier ON purchase_returns (supplier_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_status ON purchase_returns (status);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_reference ON ledger_entries (reference);