-- 018_sales_returns_financial.sql
-- Batch 4: Sales Returns — financial + accounting correctness.
--   * idempotency_key with a partial unique index — duplicate-submission protection
--   * CHECK constraints on server-computed return totals and enums
--   * index on return_items(invoice_item_id) for prior-return accumulation queries
--   * index on sales_returns(status) for the ledger/report scans

ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS idempotency_key text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_returns_idempotency_key
  ON sales_returns(idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_return_type_check
  CHECK (return_type IN ('Full', 'Partial'));
ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_refund_type_check
  CHECK (refund_type IN ('Refund', 'Exchange', 'Credit Note'));
ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_subtotal_check
  CHECK (subtotal >= 0);
ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_gst_amount_check
  CHECK (gst_amount >= 0);
ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_grand_total_check
  CHECK (grand_total >= 0);

CREATE INDEX IF NOT EXISTS idx_return_items_invoice_item ON return_items(invoice_item_id);
CREATE INDEX IF NOT EXISTS idx_sales_returns_status ON sales_returns(status);