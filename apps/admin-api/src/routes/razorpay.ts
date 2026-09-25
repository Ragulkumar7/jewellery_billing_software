import { Router, type Router as RouterType, type Request } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { authenticate, requireScope, type AuthenticatedRequest } from "../middleware/authorization.js";
import { conflict, notFound } from "../middleware/http-error.js";
import { logger } from "@repo/utils/logger";
import {
  closeUnsettledOrder,
  createRazorpayClient,
  findOpenOrderForInvoice,
  findPaymentByOrder,
  getRazorpayConfig,
  insertRazorpayAudit,
  insertRazorpayOrder,
  isRazorpayConfigured,
  paiseToRupees,
  reconcileRazorpayWebhook,
  requireRazorpayConfig,
  rupeesToPaise,
  verifyAndSettleCheckout,
  verifyWebhookSignature,
  RazorpayApiError,
  type RazorpayWebhookEntity,
} from "../services/razorpay.js";
import { round2 } from "../services/finance.js";

export const razorpayRouter: RouterType = Router();

const orderCreateSchema = z.object({
  // The ONLY accepted field. Amount is computed server-side from the invoice —
  // a client-supplied amount can never override it (zod strips unknowns).
  invoiceId: z.string().uuid(),
});

// Razorpay Checkout hands back snake_case identifiers; the SPA may forward
// them verbatim. Accept both spellings. Amount is never part of the schema.
const verifySchema = z
  .object({
    razorpayOrderId: z.string().min(1).optional(),
    razorpayPaymentId: z.string().min(1).optional(),
    razorpaySignature: z.string().min(1).optional(),
    razorpay_order_id: z.string().min(1).optional(),
    razorpay_payment_id: z.string().min(1).optional(),
    razorpay_signature: z.string().min(1).optional(),
  })
  .transform((d) => ({
    orderId: d.razorpayOrderId ?? d.razorpay_order_id,
    paymentId: d.razorpayPaymentId ?? d.razorpay_payment_id,
    signature: d.razorpaySignature ?? d.razorpay_signature,
  }));

// ---------- Create a Razorpay Checkout order for an ERP invoice ----------
//
// Amount = the invoice's server-side outstanding balance, converted to paise.
// Re-opening an order for the same invoice is idempotent — one open checkout
// order per invoice (partial unique index + the invoice row lock serializes
// concurrent creators).
razorpayRouter.post("/api/razorpay/orders", authenticate, requireScope("sales.invoice.record_payment"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = orderCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid request", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const config = getRazorpayConfig();
  if (!isRazorpayConfigured(config)) return res.status(503).json({ success: false, message: "Razorpay is not configured on this server" });
  const { keyId, keySecret } = requireRazorpayConfig(config);
  const userId = req.auth?.userId ? String(req.auth.userId) : null;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const invoiceResult = await client.query("select * from invoices where id = $1 for update", [parsed.data.invoiceId]);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");
    if (["Draft", "Cancelled", "Returned"].includes(invoice.status)) {
      throw conflict(`Payments cannot be collected on ${invoice.status} invoices`);
    }
    const outstanding = round2(Number(invoice.outstanding_balance));
    if (outstanding <= 0) throw conflict("This invoice has no outstanding balance to pay online");
    const amountPaise = rupeesToPaise(outstanding);

    // Idempotent re-open: an existing open order for the same amount is reused.
    const open = await findOpenOrderForInvoice(client, invoice.id);
    if (open && open.razorpay_order_id) {
      if (Number(open.amount_paise) === amountPaise) {
        await client.query("commit");
        return res.json({
          success: true,
          data: { keyId, orderId: open.razorpay_order_id, amountPaise: Number(open.amount_paise), currency: open.currency, invoiceId: invoice.id, invoiceNumber: invoice.invoice_number, reused: true },
        });
      }
      // The outstanding balance changed since the previous attempt — supersede it.
      await closeUnsettledOrder(client, { orderId: open.id, status: "Expired", errorDescription: "Superseded by a new order after the outstanding balance changed" });
    }

    const receipt = `ERP-${invoice.invoice_number}`;
    const api = createRazorpayClient({ keyId, keySecret });
    let order;
    try {
      order = await api.createOrder({
        amountPaise,
        currency: "INR",
        receipt,
        notes: { invoiceId: invoice.id, invoiceNumber: invoice.invoice_number },
      });
    } catch (error) {
      logger.warn({ error: error instanceof Error ? error.message : error }, "Razorpay order creation failed");
      if (error instanceof RazorpayApiError) throw conflict(`Razorpay rejected the order: ${error.message}`);
      throw error;
    }
    const stored = await insertRazorpayOrder(client, {
      invoiceId: invoice.id,
      razorpayOrderId: order.id,
      amountPaise: order.amount,
      currency: order.currency || "INR",
      receipt,
      userId,
    });
    await insertRazorpayAudit(client, {
      userId,
      action: "Created Razorpay Payment Order",
      recordId: invoice.id,
      recordType: "Invoice",
      newValue: { invoiceNumber: invoice.invoice_number, amount: paiseToRupees(amountPaise), razorpayOrderId: order.id },
      remarks: `Razorpay checkout order ${order.id} created for ${invoice.invoice_number} — ₹${paiseToRupees(amountPaise)}`,
    });
    await client.query("commit");
    res.status(201).json({
      success: true,
      data: { keyId, orderId: stored.razorpay_order_id, amountPaise: Number(stored.amount_paise), currency: stored.currency, invoiceId: invoice.id, invoiceNumber: invoice.invoice_number, reused: false },
    });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// ---------- Verify a completed checkout and settle the payment ----------
//
// The browser's success callback is NEVER trusted alone (see the service).
razorpayRouter.post("/api/razorpay/payments/verify", authenticate, requireScope("sales.invoice.record_payment"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid verification payload", issues: parsed.error.issues });
  const { orderId, paymentId, signature } = parsed.data;
  if (!orderId || !paymentId || !signature) {
    return res.status(400).json({ success: false, message: "razorpay_order_id, razorpay_payment_id and razorpay_signature are required" });
  }
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const config = getRazorpayConfig();
  if (!isRazorpayConfigured(config)) return res.status(503).json({ success: false, message: "Razorpay is not configured on this server" });
  const { keyId, keySecret } = requireRazorpayConfig(config);
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await verifyAndSettleCheckout(client, { orderId, paymentId, signature, userId: req.auth?.userId ? String(req.auth.userId) : null }, {
      config: { keyId, keySecret },
      api: createRazorpayClient({ keyId, keySecret }),
    });
    await client.query("commit");
    res.json({ success: true, data: { payment: result.payment, invoice: result.invoice, idempotentReplay: result.idempotentReplay } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    // A concurrent settle that already inserted the payment wins the race —
    // return its result as an idempotent replay.
    if ((error as { code?: string }).code === "23505") {
      const existing = await findPaymentByOrder(pool, orderId).catch(() => null);
      if (existing) return res.json({ success: true, data: { payment: existing, invoice: null, idempotentReplay: true } });
    }
    next(error);
  } finally {
    client.release();
  }
});

// ---------- Webhook reconciliation ----------
//
// Signature-verified (HMAC-SHA256 over the raw body with RAZORPAY_WEBHOOK_SECRET).
// Unauthenticated by design — the signature IS the authentication. Raw body is
// captured by the app-level express.json `verify` hook. Acknowledging with 2xx
// tells Razorpay to stop retrying; only supported events are reconciled.
razorpayRouter.post("/api/razorpay/webhooks", async (req: Request, res, next) => {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  const config = getRazorpayConfig();
  if (!config.webhookSecret) return res.status(503).json({ success: false, message: "Razorpay webhooks are not configured" });
  const signature = req.header("x-razorpay-signature");
  if (!verifyWebhookSignature({ rawBody, signature, secret: config.webhookSecret })) {
    return res.status(401).json({ success: false, message: "Invalid webhook signature" });
  }
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });

  const payload = req.body as { event?: string; id?: string; payload?: { payment?: { entity?: RazorpayWebhookEntity } } };
  const eventType = payload.event;
  const eventId = typeof payload.id === "string" && payload.id ? payload.id : null;
  const entity = payload.payload?.payment?.entity;

  // Unsupported events are acknowledged (200) so Razorpay stops retrying.
  if (!eventType || !["payment.captured", "payment.failed"].includes(eventType) || !entity?.id || !entity.order_id) {
    return res.json({ success: true, ignored: true });
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await reconcileRazorpayWebhook(client, { eventType: eventType as "payment.captured" | "payment.failed", eventId, entity });
    await client.query("commit");
    res.json({ success: true, ...result });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});
