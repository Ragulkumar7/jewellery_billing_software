// Razorpay (TEST mode) payment integration service.
//
// Design rules (mirroring how Shopify is integrated elsewhere in this repo):
//   * The Razorpay REST API is called with the platform's native fetch() and
//     HTTP Basic auth — no third-party SDK dependency is introduced.
//   * Amounts are always computed SERVER-SIDE from the ERP invoice; the client
//     never supplies a final amount.
//   * A payment only becomes an ERP `payments` row after server-side signature
//     verification (checkout) or a signature-verified webhook — never from a
//     browser success callback alone.
//   * Settlement writes through the EXISTING payments / invoices / customers /
//     ledger_entries / activity_logs flow (identical semantics to the manual
//     "record payment" route). No parallel payment system is created.
//   * Secrets never leave the server. Only the public key id and gateway
//     identifiers are ever returned to the frontend.

import { createHmac, timingSafeEqual } from "node:crypto";
import { badRequest, conflict, isHttpError, notFound, serviceUnavailable } from "../middleware/http-error.js";
import { ledgerSign } from "./accounting-rules.js";
import { derivePaymentStatus, paiseToRupees, round2, rupeesToPaise } from "./finance.js";

export { paiseToRupees, round2, rupeesToPaise };

export const RAZORPAY_API_BASE = "https://api.razorpay.com/v1";

// ---------- Money helpers (INR) ----------
// Canonical implementations live in ./finance.js and are re-exported above.

// ---------- Configuration (read at request time so tests can set env) ----------

export type RazorpayConfig = {
  keyId?: string;
  keySecret?: string;
  webhookSecret?: string;
};

export function getRazorpayConfig(): RazorpayConfig {
  const config: RazorpayConfig = {};
  if (process.env.RAZORPAY_KEY_ID) config.keyId = process.env.RAZORPAY_KEY_ID;
  if (process.env.RAZORPAY_KEY_SECRET) config.keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (process.env.RAZORPAY_WEBHOOK_SECRET) config.webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  return config;
}

export function isRazorpayConfigured(config: RazorpayConfig): boolean {
  return Boolean(config.keyId && config.keySecret);
}

export function requireRazorpayConfig(config: RazorpayConfig): { keyId: string; keySecret: string } {
  if (!config.keyId || !config.keySecret) {
    throw serviceUnavailable("Razorpay is not configured on this server");
  }
  return { keyId: config.keyId, keySecret: config.keySecret };
}

// ---------- Signature verification (server-side only) ----------

function constantTimeEqualHex(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex, "hex");
  const b = Buffer.from(expectedHex, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// Razorpay Checkout payment signature: HMAC-SHA256(keySecret, `${orderId}|${paymentId}`),
// hex-encoded. This is the authoritative proof that a payment belongs to the
// order we created. Never trust the browser's success callback alone.
export function verifyPaymentSignature(args: {
  orderId: string;
  paymentId: string;
  signature: string | undefined;
  secret: string | undefined;
}): boolean {
  const { orderId, paymentId, signature, secret } = args;
  if (!orderId || !paymentId || !signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
  return constantTimeEqualHex(signature.toLowerCase(), expected);
}

// Razorpay Webhook signature: HMAC-SHA256(webhookSecret, rawBody), hex-encoded,
// sent in the `x-razorpay-signature` header.
export function verifyWebhookSignature(args: {
  rawBody: Buffer | undefined;
  signature: string | undefined;
  secret: string | undefined;
}): boolean {
  const { rawBody, signature, secret } = args;
  if (!rawBody || rawBody.length === 0 || !signature || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return constantTimeEqualHex(signature.toLowerCase(), expected);
}

// ---------- Razorpay REST client (official API, native fetch) ----------

export class RazorpayApiError extends Error {
  readonly code: string | null;
  readonly statusCode: number;

  constructor(message: string, code: string | null = null, statusCode = 502) {
    super(message);
    this.name = "RazorpayApiError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type RazorpayOrderPayload = {
  id: string;
  amount: number;
  amount_paid: number;
  currency: string;
  receipt: string;
  status: string;
};

export type RazorpayPaymentPayload = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  error_code?: string | null;
  error_description?: string | null;
};

export type RazorpayApi = {
  createOrder(input: { amountPaise: number; currency: string; receipt: string; notes?: Record<string, string> }): Promise<RazorpayOrderPayload>;
  fetchPayment(paymentId: string): Promise<RazorpayPaymentPayload | null>;
};

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const RAZORPAY_DEFAULT_TIMEOUT_MS = 30_000;

function razorpayTimeoutMs(): number {
  const raw = Number(process.env.RAZORPAY_REQUEST_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : RAZORPAY_DEFAULT_TIMEOUT_MS;
}

export function createRazorpayClient(
  config: { keyId: string; keySecret: string },
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
  timeoutMs: number = razorpayTimeoutMs(),
): RazorpayApi {
  const authorization = `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`, "utf8").toString("base64")}`;
  const headers: Record<string, string> = { Authorization: authorization, "Content-Type": "application/json" };

  async function call<T>(path: string, init?: { method?: string; body?: string }): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let text: string;
    let status: number;
    let ok: boolean;
    try {
      const response = await fetchImpl(`${RAZORPAY_API_BASE}${path}`, { ...init, headers, signal: controller.signal });
      status = response.status;
      ok = response.ok;
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new RazorpayApiError(`Razorpay request timed out after ${timeoutMs}ms`, "TIMEOUT", 504);
      }
      throw new RazorpayApiError(`Failed to reach Razorpay: ${error instanceof Error ? error.message : String(error)}`, "NETWORK", 502);
    } finally {
      clearTimeout(timer);
    }
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!ok) {
      const description = body?.error?.description ?? `Razorpay API returned HTTP ${status}`;
      throw new RazorpayApiError(description, body?.error?.code ?? null, status);
    }
    return body as T;
  }

  return {
    async createOrder(input) {
      const body: Record<string, unknown> = { amount: input.amountPaise, currency: input.currency, receipt: input.receipt };
      if (input.notes) body.notes = input.notes;
      return call<RazorpayOrderPayload>("/orders", { method: "POST", body: JSON.stringify(body) });
    },
    async fetchPayment(paymentId) {
      try {
        return await call<RazorpayPaymentPayload>(`/payments/${paymentId}`);
      } catch (error) {
        if (error instanceof RazorpayApiError && error.statusCode === 404) return null;
        throw error;
      }
    },
  };
}

// ---------- ERP row shapes ----------

export type RazorpayOrderRow = {
  id: string;
  invoice_id: string;
  razorpay_order_id: string | null;
  idempotency_key: string;
  amount_paise: string | number;
  currency: string;
  receipt: string;
  status: string;
  payment_id: string | null;
};

export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
};

// ---------- Order creation (runs inside the route's transaction) ----------
//
// The caller must already hold `select ... from invoices where id = $1 for update`
// so concurrent order creation for the same invoice serializes, and the partial
// unique index (one 'Created' order per invoice) is the final backstop.
export async function insertRazorpayOrder(client: Queryable, args: {
  invoiceId: string;
  razorpayOrderId: string;
  amountPaise: number;
  currency: string;
  receipt: string;
  userId: string | null;
}): Promise<RazorpayOrderRow> {
  const { rows } = await client.query(
    `insert into razorpay_orders (invoice_id, razorpay_order_id, amount_paise, currency, receipt, created_by)
     values ($1, $2, $3, $4, $5, $6)
     returning id, invoice_id, razorpay_order_id, idempotency_key, amount_paise, currency, receipt, status, payment_id`,
    [args.invoiceId, args.razorpayOrderId, args.amountPaise, args.currency, args.receipt, args.userId ?? null],
  );
  return rows[0] as RazorpayOrderRow;
}

export async function findOpenOrderForInvoice(client: Queryable, invoiceId: string): Promise<RazorpayOrderRow | null> {
  const { rows } = await client.query(
    `select id, invoice_id, razorpay_order_id, idempotency_key, amount_paise, currency, receipt, status, payment_id
     from razorpay_orders where invoice_id = $1 and status = 'Created' order by created_at desc limit 1`,
    [invoiceId],
  );
  return rows[0] ?? null;
}

export async function findOrderByGatewayId(client: Queryable, orderId: string): Promise<RazorpayOrderRow | null> {
  const { rows } = await client.query(
    `select id, invoice_id, razorpay_order_id, idempotency_key, amount_paise, currency, receipt, status, payment_id
     from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1`,
    [orderId],
  );
  return rows[0] ?? null;
}

// Row-locking variant used by the settlement paths (checkout verification and
// webhook reconciliation). Serializes concurrent attempts for the same order so
// exactly one of them settles and the rest observe the terminal 'Captured'
// state and replay instead of double-posting.
export async function lockOrderByGatewayId(client: Queryable, orderId: string): Promise<RazorpayOrderRow | null> {
  const { rows } = await client.query(
    `select id, invoice_id, razorpay_order_id, idempotency_key, amount_paise, currency, receipt, status, payment_id
     from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update`,
    [orderId],
  );
  return rows[0] ?? null;
}

// ---------- Settlement ----------

export type SettleResult = {
  payment: any;
  invoice: any;
  newOutstanding: number;
  paymentStatus: string;
};

// Settles a verified, captured Razorpay payment into the ERP. Runs inside the
// route/webhook transaction; the razorpay_orders row MUST already be locked
// (`for update`) so two verification requests / a verification + a webhook for
// the same order serialize and only one can settle.
//
// The amount is the order's server-computed amount (caller cross-checks it
// against the gateway) — never anything derived from the client request.
export async function settleRazorpayPayment(client: Queryable, args: {
  order: RazorpayOrderRow;
  paymentId: string;
  amountPaise: number;
  userId: string | null;
  webhookEventId?: string;
}): Promise<SettleResult> {
  const { order, paymentId, amountPaise, userId, webhookEventId } = args;

  if (order.razorpay_order_id && paymentId) {
    const existing = await client.query(
      "select p.* from payments p where p.gateway_payment_id = $1 or (p.gateway_order_id = $2 and p.gateway_payment_id is not null) limit 1",
      [paymentId, order.razorpay_order_id],
    );
    if (existing.rows[0]) {
      throw conflict("This Razorpay payment has already been recorded");
    }
  }

  const amount = paiseToRupees(amountPaise);
  if (amount <= 0) throw badRequest("Captured payment amount is invalid");

  const invoiceResult = await client.query("select * from invoices where id = $1 for update", [order.invoice_id]);
  const invoice = invoiceResult.rows[0];
  if (!invoice) throw badRequest("The invoice for this payment no longer exists");
  if (["Cancelled", "Returned", "Draft"].includes(invoice.status)) {
    throw conflict(`Invoice ${invoice.invoice_number} is ${invoice.status} and can no longer accept this payment`);
  }
  if (amount > Number(invoice.outstanding_balance) + 0.001) {
    throw conflict(
      `Captured amount ₹${amount} exceeds the outstanding balance of ₹${invoice.outstanding_balance} on invoice ${invoice.invoice_number}. ` +
        "No ERP payment was recorded — refund the excess at the Razorpay dashboard.",
    );
  }

  const newPaid = round2(Number(invoice.amount_paid) + amount);
  const newOutstanding = round2(Number(invoice.grand_total) - newPaid);
  const paymentStatus = derivePaymentStatus(newOutstanding);

  const paymentResult = await client.query(
    `insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, status, notes, payment_date, created_by, gateway, gateway_order_id, gateway_payment_id)
     values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Incoming', 'Invoice Payment', $1, $2, $3, $4, 'Razorpay', 'Completed', $5, current_date, $6, 'Razorpay', $7, $8) returning *`,
    [
      invoice.customer_name,
      invoice.customer_id ?? null,
      invoice.invoice_number,
      amount,
      `Razorpay payment ${paymentId}${order.razorpay_order_id ? ` on order ${order.razorpay_order_id}` : ""}`,
      userId ?? null,
      order.razorpay_order_id ?? null,
      paymentId,
    ],
  );
  const payment = paymentResult.rows[0];

  await client.query(
    "update invoices set amount_paid = $2, outstanding_balance = $3, payment_status = $4, status = $4, updated_at = now() where id = $1",
    [invoice.id, newPaid, newOutstanding, paymentStatus],
  );
  if (invoice.customer_id) {
    await client.query(
      "update customers set outstanding_balance = greatest(0, outstanding_balance - $1) where id = $2",
      [amount, invoice.customer_id],
    );
  }

  // Existing single-sided ledger conventions (see accounting-rules.ts):
  // an Incoming payment is a credit against the invoice debit.
  const sign = ledgerSign("Incoming", "Invoice Payment", amount);
  await client.query(
    "insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Incoming Payment', $1, $2, $3, $4, $5)",
    [invoice.invoice_number, sign.debit, sign.credit, `Razorpay payment received on invoice ${invoice.invoice_number}`, userId ?? null],
  );

  await client.query(
    "insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Recorded Invoice Payment', $2, 'Invoice', $3, $4)",
    [
      userId ?? null,
      invoice.id,
      JSON.stringify({
        invoiceNumber: invoice.invoice_number,
        amount,
        method: "Razorpay",
        balance: newOutstanding,
        razorpayOrderId: order.razorpay_order_id,
        razorpayPaymentId: paymentId,
      }),
      `₹${amount} received on ${invoice.invoice_number} via Razorpay`,
    ],
  );

  const setStatus: string[] = ["status = 'Captured'", "payment_id = $2", "captured_at = now()", "updated_at = now()"];
  const statusValues: unknown[] = [order.id, paymentId];
  if (webhookEventId) {
    setStatus.push("webhook_event_id = $3");
    statusValues.push(webhookEventId);
  }
  await client.query(`update razorpay_orders set ${setStatus.join(", ")} where id = $1`, statusValues);

  return { payment, invoice, newOutstanding, paymentStatus };
}

// ---------- Replay lookup (idempotent retries after a successful settle) ----------

export async function findPaymentByOrder(client: Queryable, orderId: string): Promise<any | null> {
  const { rows } = await client.query(
    "select * from payments where gateway_order_id = $1 and status = 'Completed' order by created_at limit 1",
    [orderId],
  );
  return rows[0] ?? null;
}

// Marks a razorpay order terminal without settling (used when a captured
// payment can no longer be settled into the ERP). Audited so the amount that
// must be refunded at the gateway is never silently lost.
// ---------- Audit helper (transactional) ----------

// Razorpay events are audited into the SAME activity_logs flow the rest of the
// ERP uses. Only public gateway identifiers and amounts are ever recorded —
// never secrets or payment-instrument data.
export async function insertRazorpayAudit(client: Queryable, args: {
  userId: string | null;
  action: string;
  recordId: string | null;
  recordType: string;
  newValue: Record<string, unknown>;
  remarks: string;
  status?: "Success" | "Failed";
}) {
  await client.query(
    "insert into activity_logs (user_id, module, action, record_id, record_type, status, new_value, remarks) values ($1, 'Sales', $2, $3, $4, $5, $6, $7)",
    [args.userId ?? null, args.action, args.recordId ?? null, args.recordType, args.status ?? "Success", JSON.stringify(args.newValue), args.remarks],
  );
}

// ---------- Checkout verification + settlement (runs in the caller's tx) ----------

export type CheckoutVerifyArgs = {
  orderId: string;
  paymentId: string;
  signature: string;
  userId: string | null;
};

export type CheckoutVerifyResult = {
  payment: any;
  invoice: any;
  idempotentReplay: boolean;
};

// Server-side verification of a completed Razorpay Checkout. The order row is
// locked so concurrent retries serialize; a replayed request for an already
// settled order returns the original result instead of double-posting.
export async function verifyAndSettleCheckout(
  client: Queryable,
  args: CheckoutVerifyArgs,
  deps: { config: { keyId: string; keySecret: string }; api: RazorpayApi },
): Promise<CheckoutVerifyResult> {
  const order = await lockOrderByGatewayId(client, args.orderId);
  if (!order) throw notFound("Razorpay order not found");

  if (order.status === "Captured") {
    const existing = await findPaymentByOrder(client, args.orderId);
    if (!existing) throw conflict("This Razorpay order is already captured but its ERP payment cannot be found — contact support");
    const invRes = await client.query("select * from invoices where id = $1", [order.invoice_id]);
    return { payment: existing, invoice: invRes.rows[0] ?? null, idempotentReplay: true };
  }
  if (order.status === "Failed" || order.status === "Closed") {
    throw conflict(`This Razorpay order is ${order.status.toLowerCase()} and cannot be settled`);
  }
  if (!order.razorpay_order_id) throw conflict("Razorpay order has no gateway order id");

  // 1) Signature — the browser callback is never trusted on its own.
  const valid = verifyPaymentSignature({
    orderId: order.razorpay_order_id,
    paymentId: args.paymentId,
    signature: args.signature,
    secret: deps.config.keySecret,
  });
  if (!valid) {
    await insertRazorpayAudit(client, {
      userId: args.userId,
      action: "Razorpay Payment Verification Failed",
      recordId: order.invoice_id,
      recordType: "Invoice",
      status: "Failed",
      newValue: { razorpayOrderId: order.razorpay_order_id, razorpayPaymentId: args.paymentId, reason: "signature_mismatch" },
      remarks: "Razorpay checkout signature verification failed — payment NOT recorded",
    });
    throw badRequest("Payment signature verification failed");
  }

  // 2) Re-confirm with the gateway: the payment exists, belongs to our order
  // and is captured for exactly the server-computed order amount.
  const remote = await deps.api.fetchPayment(args.paymentId);
  if (!remote || remote.order_id !== order.razorpay_order_id) {
    throw conflict("The payment does not belong to this Razorpay order — nothing recorded");
  }
  if (remote.status !== "captured") {
    throw conflict(`Payment is not captured (status: ${remote.status}) — nothing recorded`);
  }
  if (Number(remote.amount) !== Number(order.amount_paise)) {
    await insertRazorpayAudit(client, {
      userId: args.userId,
      action: "Razorpay Payment Verification Failed",
      recordId: order.invoice_id,
      recordType: "Invoice",
      status: "Failed",
      newValue: {
        razorpayOrderId: order.razorpay_order_id,
        razorpayPaymentId: args.paymentId,
        expectedPaise: Number(order.amount_paise),
        actualPaise: Number(remote.amount),
        reason: "amount_mismatch",
      },
      remarks: "Razorpay captured amount differs from the ERP order amount — payment NOT recorded",
    });
    throw conflict("Captured amount does not match the invoice amount — no ERP payment was recorded");
  }

  // 3) Settle through the existing ERP flow.
  const result = await settleRazorpayPayment(client, {
    order,
    paymentId: args.paymentId,
    amountPaise: Number(order.amount_paise),
    userId: args.userId,
  });
  return { payment: result.payment, invoice: result.invoice, idempotentReplay: false };
}

// ---------- Webhook reconciliation (runs in the caller's tx) ----------

export type RazorpayWebhookEntity = {
  id?: string;
  order_id?: string;
  amount?: number;
  currency?: string;
  status?: string;
  error_code?: string | null;
  error_description?: string | null;
};

export type WebhookReconcileResult =
  | { outcome: "settled"; paymentId: string }
  | { outcome: "replay" }
  | { outcome: "failed" }
  | { outcome: "ignored" }
  | { outcome: "not_settleable" };

// Reconciles a signature-verified Razorpay webhook event into the ERP. Only
// payment.captured / payment.failed are meaningful to this ERP; everything else
// is acknowledged and ignored. Duplicate deliveries are safe: the order row is
// locked, and an already-settled order replays instead of double-posting.
export async function reconcileRazorpayWebhook(
  client: Queryable,
  args: { eventType: "payment.captured" | "payment.failed"; eventId: string | null; entity: RazorpayWebhookEntity },
): Promise<WebhookReconcileResult> {
  const { eventType, eventId, entity } = args;
  if (!entity.id || !entity.order_id) return { outcome: "ignored" };

  const order = await lockOrderByGatewayId(client, entity.order_id);
  if (!order) return { outcome: "ignored" }; // an order this ERP never created

  if (eventType === "payment.failed") {
    if (order.status === "Created" || order.status === "Expired") {
      await closeUnsettledOrder(client, {
        orderId: order.id,
        status: "Failed",
        paymentId: entity.id,
        errorCode: entity.error_code ?? null,
        errorDescription: entity.error_description ?? null,
        ...(eventId ? { webhookEventId: eventId } : {}),
      });
      await insertRazorpayAudit(client, {
        userId: null,
        action: "Razorpay Payment Failed",
        recordId: order.invoice_id,
        recordType: "Invoice",
        status: "Failed",
        newValue: { razorpayOrderId: order.razorpay_order_id, razorpayPaymentId: entity.id },
        remarks: `Razorpay payment ${entity.id} failed — invoice NOT marked paid`,
      });
      return { outcome: "failed" };
    }
    return { outcome: "ignored" };
  }

  // payment.captured
  if (order.status === "Captured") return { outcome: "replay" };
  if (order.status === "Closed" || order.status === "Failed") {
    // Money may have arrived for an order this ERP closed — never auto-settle;
    // flag it so the amount is manually reviewed/refunded at the gateway.
    await insertRazorpayAudit(client, {
      userId: null,
      action: "Razorpay Payment Not Settled",
      recordId: order.invoice_id,
      recordType: "Invoice",
      status: "Failed",
      newValue: { razorpayOrderId: order.razorpay_order_id, razorpayPaymentId: entity.id, orderStatus: order.status },
      remarks: `Captured webhook arrived for a ${order.status.toLowerCase()} Razorpay order — manual review required`,
    });
    return { outcome: "ignored" };
  }
  if (!order.razorpay_order_id || entity.status !== "captured") return { outcome: "ignored" };
  if (Number(entity.amount) !== Number(order.amount_paise)) {
    await closeUnsettledOrder(client, {
      orderId: order.id,
      status: "Closed",
      paymentId: entity.id,
      errorCode: "amount_mismatch",
      errorDescription: `Webhook amount ${entity.amount} differs from order amount ${order.amount_paise}`,
      ...(eventId ? { webhookEventId: eventId } : {}),
    });
    await insertRazorpayAudit(client, {
      userId: null,
      action: "Razorpay Payment Not Settled",
      recordId: order.invoice_id,
      recordType: "Invoice",
      status: "Failed",
      newValue: {
        razorpayOrderId: order.razorpay_order_id,
        razorpayPaymentId: entity.id,
        expectedPaise: Number(order.amount_paise),
        actualPaise: Number(entity.amount),
        reason: "amount_mismatch",
      },
      remarks: "Razorpay webhook amount mismatch — payment NOT recorded, manual review required",
    });
    return { outcome: "not_settleable" };
  }

  try {
    const result = await settleRazorpayPayment(client, {
      order,
      paymentId: entity.id,
      amountPaise: Number(entity.amount),
      userId: null,
      ...(eventId ? { webhookEventId: eventId } : {}),
    });
    return { outcome: "settled", paymentId: result.payment.id };
  } catch (error) {
    // The invoice is no longer payable for the captured amount (paid by other
    // means, cancelled, returned). Close the order so reconciliation ends and
    // audit it — the money must be refunded at the gateway dashboard.
    if (isHttpError(error)) {
      await closeUnsettledOrder(client, {
        orderId: order.id,
        status: "Closed",
        paymentId: entity.id,
        errorCode: "not_settleable",
        errorDescription: error.message,
        ...(eventId ? { webhookEventId: eventId } : {}),
      });
      await insertRazorpayAudit(client, {
        userId: null,
        action: "Razorpay Payment Not Settled",
        recordId: order.invoice_id,
        recordType: "Invoice",
        status: "Failed",
        newValue: { razorpayOrderId: entity.order_id, razorpayPaymentId: entity.id, reason: error.message },
        remarks: "Razorpay payment could not be settled into the ERP — manual refund at the gateway required",
      });
      return { outcome: "not_settleable" };
    }
    throw error;
  }
}

export async function closeUnsettledOrder(client: Queryable, args: {
  orderId: string;
  status: "Failed" | "Closed" | "Expired";
  paymentId?: string;
  errorCode?: string | null;
  errorDescription?: string | null;
  webhookEventId?: string;
}): Promise<void> {
  const columns: [string, unknown][] = [["status", args.status]];
  if (args.paymentId) columns.push(["payment_id", args.paymentId]);
  if (args.errorCode) columns.push(["error_code", args.errorCode]);
  if (args.errorDescription) columns.push(["error_description", args.errorDescription]);
  if (args.webhookEventId) columns.push(["webhook_event_id", args.webhookEventId]);
  const sets = columns.map(([column], index) => `${column} = $${index + 2}`);
  sets.push("updated_at = now()");
  const values = columns.map(([, value]) => value);
  await client.query(`update razorpay_orders set ${sets.join(", ")} where id = $1`, [args.orderId, ...values]);
}
