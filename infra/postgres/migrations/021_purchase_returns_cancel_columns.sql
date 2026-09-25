-- Add the missing cancelled_at / cancelled_by columns to purchase_returns.
--
-- WHY: the Purchase Return status route (purchases.ts) supports a Cancel action
-- and writes cancelled_at = now(), cancelled_by = $3 in the same UPDATE that
-- migration 012's purchase_invoices_cancel flow uses. purchase_invoices has
-- these columns (added in 012) but purchase_returns never did, so cancelling a
-- purchase return always failed with a 500 (SQLSTATE 42703 undefined column)
-- and left the return stuck Draft. These columns mirror the purchase_invoices
-- definitions exactly (012 lines 88-89).
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE purchase_returns ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id);
