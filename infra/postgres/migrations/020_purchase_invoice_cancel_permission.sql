-- Register the missing purchase.invoice.cancel permission key and grant it to
-- the Purchases-capable roles.
--
-- WHY: migration 002 (identity_authorization) registered purchase invoice
-- permissions view/create/edit/approve but omitted `purchase.invoice.cancel`.
-- The Purchase Invoice status route (purchases.ts) gates the Cancel action on
-- `purchase.invoice.cancel`; with no such key in the registry every user was
-- rejected with 403 and the (Draft-only) cancel workflow was unreachable.
-- This mirrors the permission-carry pattern already used for
-- purchase.supplier.deactivate in migration 012.
--
-- Master Admin / Manager / Purchase User all hold the Purchases module-level
-- grants and therefore receive the new key automatically (see 002 lines
-- 102-115); the explicit grants below keep the membership explicit and
-- idempotent, matching 012.
INSERT INTO permissions(key, module, resource, action) VALUES
  ('purchase.invoice.cancel','Purchases','invoice','cancel')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions(role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON (
  r.name IN ('Master Admin', 'Manager', 'Purchase User') AND p.key = 'purchase.invoice.cancel'
)
ON CONFLICT DO NOTHING;
