-- 019_razorpay_payments.sql
-- Batch 8A: Razorpay TEST-mode payment integration.
--
-- Razorpay payments are settled into the EXISTING ERP architecture — the
-- settlement inserts a regular `payments` row (direction 'Incoming',
-- payment_type 'Invoice Payment', payment_method 'Razorpay') and flows through
-- the invoice / customer / ledger updates exactly like a manual payment.
--
-- What is added here:
--   * razorpay_orders — one row per Razorpay checkout order created for an ERP
--     invoice. It exists BEFORE any money moves (an ERP `payments` row is only
--     created after server-side verification/webhook confirmation), carries the
--     server-computed amount in paise, and is the idempotency anchor that both
--     the checkout-verification endpoint and the webhook reconciler lock on.
--   * payments gains gateway identifier columns so a settled Razorpay payment
--     can be audited, reconciled and (later) refunded by Razorpay IDs.
--
-- No secret keys, card numbers, UPI details or other sensitive payment data
-- are stored — only public gateway identifiers and verification metadata.

-- ---------- razorpay_orders ----------
CREATE TABLE IF NOT EXISTS razorpay_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES invoices(id),
  -- Razorpay order id returned by the gateway (public, safe to store).
  razorpay_order_id text UNIQUE,
  -- Server-side idempotency for order creation (client never supplies one).
  idempotency_key uuid NOT NULL DEFAULT gen_random_uuid(),
  -- Amount captured at order creation, in paise (INR smallest unit). Derived
  -- server-side from the invoice outstanding balance — never from the client.
  amount_paise integer NOT NULL CHECK (amount_paise > 0),
  currency text NOT NULL DEFAULT 'INR',
  -- ERP receipt shown to Razorpay (invoice number based).
  receipt text NOT NULL,
  -- 'Created'  = checkout order opened, awaiting payment.
  -- 'Captured' = a verified captured payment was settled into the ERP.
  -- 'Failed'   = the payment attempt failed (payment.failed event / rejection).
  -- 'Expired'  = superseded by a newer order for the same invoice.
  -- 'Closed'   = a captured payment could not be settled (invoice no longer
  --              payable) and must be refunded at the gateway manually.
  status text NOT NULL DEFAULT 'Created'
    CHECK (status IN ('Created', 'Captured', 'Failed', 'Expired', 'Closed')),
  payment_id text,
  signature text,
  error_code text,
  error_description text,
  webhook_event_id text,
  captured_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- At most ONE open checkout order per invoice: repeated "create order" calls
-- are idempotent and return the existing order instead of opening a second
-- checkout (which could otherwise double-charge the customer).
CREATE UNIQUE INDEX IF NOT EXISTS idx_razorpay_orders_open_invoice
  ON razorpay_orders(invoice_id) WHERE status = 'Created';

CREATE INDEX IF NOT EXISTS idx_razorpay_orders_invoice ON razorpay_orders(invoice_id);
CREATE INDEX IF NOT EXISTS idx_razorpay_orders_status ON razorpay_orders(status);

-- ---------- payments ----------
-- Public gateway identifiers only. gateway_payment_id is globally unique so a
-- Razorpay payment can never be settled into the ERP twice, even if two
-- verification requests or a verification + a webhook race.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_order_id text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_payment_id text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gateway_refund_id text;

CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_gateway_payment
  ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payments_gateway_order
  ON payments(gateway_order_id) WHERE gateway_order_id IS NOT NULL;
