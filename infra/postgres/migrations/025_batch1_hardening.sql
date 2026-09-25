-- ---------------------------------------------------------------------------
-- 025_batch1_hardening.sql
--
-- Batch 1 production-hardening migration:
--
--   * Part E: register the missing `purchase.return.cancel` permission key and
--     grant it to the Purchases-capable roles. purchases.ts gates the Purchase
--     Return Cancel action on `purchase.return.cancel`; with no such key in the
--     registry every user was rejected with 403 and the return-cancel workflow
--     was unreachable. Mirrors the permission-carry pattern of 020.
--
--   * Part F: the business allows EXACTLY ONE purity (92.5 Sterling Silver)
--     and EXACTLY ONE GST rate (3%). The API schema enforces these values
--     (catalog.ts productSchema); this migration adds DB-level CHECK
--     constraints as a last line of defense against any non-API writer. They
--     are added NOT VALID: existing legacy rows are not scanned, so a
--     historically-divergent row cannot break the migration, while every new
--     insert/update must conform.
--
--   * Part G: the ERP must never fabricate a "Walk-in Customer" when real PII
--     is unavailable (Shopify restrictions, held bills without a chosen
--     customer). The fabricated DEFAULT on held_bills.customer_name is dropped
--     and the column made nullable so callers explicitly express "no customer".
-- ---------------------------------------------------------------------------

-- ---------- Part E: purchase.return.cancel ----------
-- Mirror 020: register key, then grant to the Purchases-capable roles
-- (Master Admin / Manager / Purchase User hold module-level grants — see 002
-- lines 102-115 — the explicit grants keep membership idempotently explicit).
INSERT INTO permissions(key, module, resource, action) VALUES
  ('purchase.return.cancel','Purchases','return','cancel')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions(role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON (
  r.name IN ('Master Admin', 'Manager', 'Purchase User') AND p.key = 'purchase.return.cancel'
)
ON CONFLICT DO NOTHING;

-- ---------- Part F: purity / GST constants ----------
-- NOT VALID: scans no legacy rows; new writes must satisfy the constraint.
ALTER TABLE products ADD CONSTRAINT products_purity_strict CHECK (purity = '92.5') NOT VALID;
ALTER TABLE products ADD CONSTRAINT products_gst_rate_strict CHECK (gst_rate = 3) NOT VALID;

-- ---------- Part G: no fabricated walk-in customer ----------
ALTER TABLE held_bills ALTER COLUMN customer_name DROP DEFAULT;
ALTER TABLE held_bills ALTER COLUMN customer_name DROP NOT NULL;