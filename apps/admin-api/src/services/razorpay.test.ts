import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createRazorpayClient,
  RazorpayApiError,
  verifyAndSettleCheckout,
  reconcileRazorpayWebhook,
  closeUnsettledOrder,
  type RazorpayOrderRow,
  type RazorpayApi,
} from "./razorpay.js";

const KEY_SECRET = "rzp_test_s";

// A cryptographically valid checkout signature for the fake key secret above.
function validSig(orderId = "order_rzp1", paymentId = "pay_1"): string {
  return createHmac("sha256", KEY_SECRET).update(`${orderId}|${paymentId}`).digest("hex");
}

type ClientEntry = { text: string; values: unknown[] };

// Fake DB that routes responses by SQL substring (most specific first) and
// records every call. Mirror of the sales-returns test fake.
function fakeDb(overrides: Array<{ match: string; rows: any[] | ((values: unknown[]) => any[]) }> = []) {
  const calls: ClientEntry[] = [];
  const query = async (text: string, values?: unknown[]) => {
    calls.push({ text, values: values ?? [] });
    for (const override of overrides) {
      if (text.includes(override.match)) {
        const result = override.rows;
        return { rows: typeof result === "function" ? result(values ?? []) : result };
      }
    }
    return { rows: [] };
  };
  return { calls, query };
}

function callFor(calls: ClientEntry[], fragment: string): ClientEntry | undefined {
  return calls.find((c) => c.text.includes(fragment));
}

function callsFor(calls: ClientEntry[], fragment: string): ClientEntry[] {
  return calls.filter((c) => c.text.includes(fragment));
}

function orderRow(overrides: Partial<RazorpayOrderRow> = {}): RazorpayOrderRow {
  return {
    id: "o1",
    invoice_id: "inv1",
    razorpay_order_id: "order_rzp1",
    idempotency_key: "idem-1",
    amount_paise: "1030000", // ₹10,300 — matches the invoice grand total below
    currency: "INR",
    receipt: "ERP-INV-2026-0001",
    status: "Created",
    payment_id: null,
    ...overrides,
  };
}

function invoiceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "inv1",
    invoice_number: "INV-2026-0001",
    customer_id: "c1",
    customer_name: "Acme Jewels",
    status: "Partially Paid",
    payment_status: "Partially Paid",
    amount_paid: "0",
    outstanding_balance: "10300",
    grand_total: "10300",
    ...overrides,
  };
}

function fakeApi(overrides: Partial<RazorpayApi> = {}): RazorpayApi {
  return {
    async createOrder() {
      throw new Error("createOrder should not be called in these tests");
    },
    async fetchPayment() {
      return { id: "pay_1", order_id: "order_rzp1", amount: 1_030_000, currency: "INR", status: "captured" };
    },
    ...overrides,
  };
}

const deps = { config: { keyId: "rzp_test_k", keySecret: KEY_SECRET }, api: fakeApi() };

// The settle insert passes values in this order (the payment_number sequence
// expression and the Incoming/'Razorpay' literals live in the SQL text):
//   [$1 customer_name, $2 customer_id, $3 invoice_number, $4 amount,
//    $5 notes, $6 created_by, $7 gateway_order_id, $8 gateway_payment_id]
function paymentRowFromValues(values: unknown[]): Record<string, unknown> {
  return {
    id: "pay_row_1",
    payment_number: "PAY-2026-0001",
    direction: "Incoming",
    payment_type: "Invoice Payment",
    party_name: values[0],
    party_id: values[1],
    reference: values[2],
    amount: values[3],
    notes: values[4],
    created_by: values[5],
    gateway: "Razorpay",
    payment_method: "Razorpay",
    status: "Completed",
    gateway_order_id: values[6],
    gateway_payment_id: values[7],
  };
}

const capturedOrderOverride = (state: { order: RazorpayOrderRow }) => [
  {
    match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
    rows: () => [state.order],
  },
  { match: "select * from invoices where id = $1 for update", rows: () => [invoiceRow()] },
  { match: "select * from invoices where id = $1", rows: () => [invoiceRow()] },
  { match: "from payments where gateway_order_id = $1 and status = 'Completed'", rows: () => [] },
  { match: "select p.* from payments p where p.gateway_payment_id", rows: () => [] },
  { match: "insert into payments (payment_number", rows: (values: unknown[]) => [paymentRowFromValues(values)] },
  { match: "update razorpay_orders set status = 'Captured'", rows: () => [{ id: state.order.id }] },
];

// ---------- checkout verification: happy path ----------

test("verifyAndSettleCheckout settles a verified captured payment through the ERP flow", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  const result = await verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, deps);

  assert.equal(result.idempotentReplay, false);
  assert.equal(result.payment.gateway_payment_id, "pay_1");

  // Exactly one ERP payment row — the canonical invoice payment shape. The
  // ERP-identifying literals live in the SQL text; values carry the data.
  const payments = callsFor(client.calls, "insert into payments (payment_number");
  assert.equal(payments.length, 1);
  const pay = payments[0]!;
  assert.match(pay.text, /'Incoming'/);
  assert.match(pay.text, /'Invoice Payment'/);
  assert.match(pay.text, /'Razorpay'/);
  assert.equal(pay.values[2], "INV-2026-0001"); // reference = invoice number
  assert.equal(pay.values[3], 10300); // amount in rupees, derived from the order
  assert.equal(pay.values[6], "order_rzp1");
  assert.equal(pay.values[7], "pay_1");

  // Invoice + customer + ledger + audit + order state all updated together.
  const invUpdate = callFor(client.calls, "update invoices set amount_paid");
  assert.ok(invUpdate);
  assert.equal(invUpdate.values[1], 10300); // new amount_paid
  assert.equal(invUpdate.values[2], 0); // new outstanding
  assert.equal(invUpdate.values[3], "Paid"); // payment_status
  const customerUpdate = callFor(client.calls, "update customers set outstanding_balance");
  assert.ok(customerUpdate);
  assert.equal(customerUpdate.values[0], 10300);
  const ledger = callFor(client.calls, "insert into ledger_entries");
  assert.ok(ledger);
  assert.equal(ledger.values[1], 0); // debit
  assert.equal(ledger.values[2], 10300); // credit
  assert.ok(callFor(client.calls, "insert into activity_logs"));
  const orderUpdate = callFor(client.calls, "update razorpay_orders set status = 'Captured'");
  assert.ok(orderUpdate);
});

test("verifyAndSettleCheckout: a replayed verification returns the original payment without double-posting", async () => {
  const state = { order: orderRow({ status: "Captured", payment_id: "pay_1" }) };
  const client = fakeDb([
    {
      match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
      rows: () => [state.order],
    },
    { match: "select * from invoices where id = $1", rows: () => [invoiceRow()] },
    { match: "from payments where gateway_order_id = $1 and status = 'Completed'", rows: () => [{ id: "existing_pay", gateway_payment_id: "pay_1" }] },
  ]);
  const result = await verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: "sig", userId: "u1" }, deps);
  assert.equal(result.idempotentReplay, true);
  assert.equal(result.payment.id, "existing_pay");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0, "no second payment is inserted");
});

test("verifyAndSettleCheckout: an invalid signature is rejected and nothing is recorded", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  await assert.rejects(
    verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: "forged-signature", userId: "u1" }, deps),
    /signature verification failed/,
  );
  assert.equal(callsFor(client.calls, "insert into payments").length, 0, "no ERP payment is created on a bad signature");
  assert.equal(callsFor(client.calls, "insert into ledger_entries").length, 0, "no ledger entry on a bad signature");
  const audit = callFor(client.calls, "insert into activity_logs");
  assert.ok(audit, "a failed-verification audit entry is written");
});

test("verifyAndSettleCheckout: an amount mismatch with the gateway is rejected and audited", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  await assert.rejects(
    verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, {
      config: deps.config,
      api: fakeApi({
        async fetchPayment() {
          return { id: "pay_1", order_id: "order_rzp1", amount: 50, currency: "INR", status: "captured" };
        },
      }),
    }),
    /does not match the invoice amount/,
  );
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
  assert.equal(callsFor(client.calls, "insert into activity_logs").length, 1);
});

test("verifyAndSettleCheckout: a payment that is not captured is rejected", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  await assert.rejects(
    verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, {
      config: deps.config,
      api: fakeApi({
        async fetchPayment() {
          return { id: "pay_1", order_id: "order_rzp1", amount: 1_030_000, currency: "INR", status: "authorized" };
        },
      }),
    }),
    /not captured/,
  );
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
});

test("verifyAndSettleCheckout: a failed/closed order cannot be settled", async () => {
  for (const status of ["Failed", "Closed"] as const) {
    const state = { order: orderRow({ status }) };
    const client = fakeDb(capturedOrderOverride(state));
    await assert.rejects(
      verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, deps),
      new RegExp(`is ${status.toLowerCase()} and cannot be settled`),
    );
    assert.equal(callsFor(client.calls, "insert into payments").length, 0);
  }
});

test("verifyAndSettleCheckout: settlement is refused when the invoice can no longer absorb the payment", async () => {
  const state = { order: orderRow() };
  const client = fakeDb([
    {
      match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
      rows: () => [state.order],
    },
    // Already fully paid via another channel before this payment arrived.
    { match: "select * from invoices where id = $1 for update", rows: () => [invoiceRow({ status: "Paid", outstanding_balance: "0" })] },
    { match: "select * from invoices where id = $1", rows: () => [invoiceRow()] },
    { match: "from payments where gateway_order_id = $1 and status = 'Completed'", rows: () => [] },
    { match: "select p.* from payments p where p.gateway_payment_id", rows: () => [] },
    { match: "insert into payments (payment_number", rows: () => [] },
  ]);
  await assert.rejects(
    verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, deps),
    /no longer|exceeds the outstanding balance/,
  );
  assert.equal(callsFor(client.calls, "insert into payments").length, 0, "an over-payment is never settled twice");
});

test("two sequential verifications settle exactly one ERP payment (idempotent under concurrency)", async () => {
  const state = { order: orderRow() };
  const settledPayments: Record<string, unknown>[] = [];
  const client = fakeDb([
    {
      match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
      rows: () => [state.order],
    },
    { match: "select * from invoices where id = $1 for update", rows: () => [invoiceRow()] },
    { match: "select * from invoices where id = $1", rows: () => [invoiceRow()] },
    {
      match: "from payments where gateway_order_id = $1 and status = 'Completed'",
      rows: () => settledPayments,
    },
    { match: "select p.* from payments p where p.gateway_payment_id", rows: () => [] },
    {
      match: "insert into payments (payment_number",
      rows: (values: unknown[]) => {
        const row = paymentRowFromValues(values);
        settledPayments.push(row);
        return [row];
      },
    },
    // The first settle flips the order to Captured, which the second sees.
    {
      match: "update razorpay_orders set status = 'Captured'",
      rows: () => {
        state.order = { ...state.order, status: "Captured", payment_id: "pay_1" };
        return [];
      },
    },
  ]);

  const first = await verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, deps);
  assert.equal(first.idempotentReplay, false);
  const second = await verifyAndSettleCheckout(client, { orderId: "order_rzp1", paymentId: "pay_1", signature: validSig(), userId: "u1" }, deps);
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.payment.id, "pay_row_1", "the second call returns the original ERP payment");
  assert.equal(settledPayments.length, 1, "only one ERP payment row exists across both attempts");
  assert.equal(callsFor(client.calls, "insert into payments (payment_number").length, 1);
});

// ---------- webhook reconciliation ----------

const capturedEntity = { id: "pay_w1", order_id: "order_rzp1", amount: 1_030_000, currency: "INR", status: "captured" };

test("webhook: a valid payment.captured event settles the invoice", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  const result = await reconcileRazorpayWebhook(client, { eventType: "payment.captured", eventId: "evt_1", entity: capturedEntity });
  assert.equal(result.outcome, "settled");
  assert.equal(callsFor(client.calls, "insert into payments").length, 1);
  const orderUpdate = callFor(client.calls, "update razorpay_orders set status = 'Captured'");
  assert.ok(orderUpdate);
  assert.equal(orderUpdate.values[2], "evt_1", "the webhook event id is recorded on the order");
});

test("webhook: a duplicate payment.captured delivery replays without double-posting", async () => {
  const state = { order: orderRow({ status: "Captured", payment_id: "pay_w1" }) };
  const client = fakeDb([
    {
      match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
      rows: () => [state.order],
    },
  ]);
  const result = await reconcileRazorpayWebhook(client, { eventType: "payment.captured", eventId: "evt_1", entity: capturedEntity });
  assert.equal(result.outcome, "replay");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
});

test("webhook: payment.failed marks the order failed and never pays the invoice", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  const result = await reconcileRazorpayWebhook(client, {
    eventType: "payment.failed",
    eventId: "evt_fail",
    entity: { id: "pay_f", order_id: "order_rzp1", status: "failed", error_description: "Card declined" },
  });
  assert.equal(result.outcome, "failed");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
  const orderUpdate = callFor(client.calls, "update razorpay_orders set ");
  assert.ok(orderUpdate);
  assert.equal(orderUpdate.values[1], "Failed");
});

test("webhook: an amount-mismatched captured event closes the order unsettled", async () => {
  const state = { order: orderRow() };
  const client = fakeDb(capturedOrderOverride(state));
  const result = await reconcileRazorpayWebhook(client, {
    eventType: "payment.captured",
    eventId: "evt_bad",
    entity: { id: "pay_w1", order_id: "order_rzp1", amount: 1, currency: "INR", status: "captured" },
  });
  assert.equal(result.outcome, "not_settleable");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
  const audit = callFor(client.calls, "insert into activity_logs");
  assert.ok(audit);
});

test("webhook: a captured event whose invoice is no longer payable is closed for manual refund", async () => {
  const state = { order: orderRow() };
  const client = fakeDb([
    {
      match: "from razorpay_orders where razorpay_order_id = $1 order by created_at desc limit 1 for update",
      rows: () => [state.order],
    },
    { match: "select * from invoices where id = $1 for update", rows: () => [invoiceRow({ status: "Cancelled" })] },
    { match: "from payments where gateway_order_id = $1 and status = 'Completed'", rows: () => [] },
    { match: "select p.* from payments p where p.gateway_payment_id", rows: () => [] },
    { match: "insert into payments (payment_number", rows: () => [] },
    { match: "update razorpay_orders set status = $2", rows: () => [] },
  ]);
  const result = await reconcileRazorpayWebhook(client, { eventType: "payment.captured", eventId: "evt_1", entity: capturedEntity });
  assert.equal(result.outcome, "not_settleable");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
  const close = callFor(client.calls, "update razorpay_orders set status = $2");
  assert.ok(close, "the order is closed so reconciliation ends and the money is flagged for manual refund");
});

test("webhook: an order this ERP never created is ignored safely", async () => {
  const client = fakeDb([]);
  const result = await reconcileRazorpayWebhook(client, {
    eventType: "payment.captured",
    eventId: "evt_x",
    entity: { id: "pay_x", order_id: "order_from_somewhere_else", amount: 100, currency: "INR", status: "captured" },
  });
  assert.equal(result.outcome, "ignored");
});

// ---------- closeUnsettledOrder ----------

test("closeUnsettledOrder flips the order terminal with auditable details", async () => {
  const client = fakeDb([]);
  await closeUnsettledOrder(client, { orderId: "o1", status: "Closed", paymentId: "pay_9", errorCode: "not_settleable", errorDescription: "invoice not payable", webhookEventId: "evt_1" });
  const update = callFor(client.calls, "update razorpay_orders set ");
  assert.ok(update);
  assert.equal(update.values[0], "o1");
  assert.equal(update.values[1], "Closed");
  assert.match(update.text, /payment_id = \$3/);
  assert.match(update.text, /error_code = \$4/);
  assert.match(update.text, /error_description = \$5/);
  assert.match(update.text, /webhook_event_id = \$6/);
});

// ---------- createRazorpayClient: request timeout + failure classification ----------

const abortError = new DOMException("The operation was aborted.", "AbortError");

test("client: every request carries an AbortSignal for the configured timeout", async () => {
  let sawSignal = false;
  let sawUrl = "";
  const fetchImpl = async (url: string, init?: { signal?: AbortSignal }) => {
    sawUrl = url;
    sawSignal = init?.signal instanceof AbortSignal;
    return { ok: true, status: 200, text: async () => JSON.stringify({ id: "order_rzp9", amount: 100, amount_paid: 0, currency: "INR", receipt: "ERP-X", status: "created" }) };
  };
  const api = createRazorpayClient({ keyId: "k", keySecret: "s" }, fetchImpl as Parameters<typeof createRazorpayClient>[1], 1234);
  const order = await api.createOrder({ amountPaise: 100, currency: "INR", receipt: "ERP-X" });
  assert.equal(order.id, "order_rzp9");
  assert.ok(sawSignal, "fetch must receive an AbortSignal so a hung request aborts after timeoutMs");
  assert.ok(sawUrl.startsWith("https://api.razorpay.com/v1/orders"), "requests go to the Razorpay v1 base URL");
});

test("client: a timed-out request maps to a 504 TIMEOUT RazorpayApiError", async () => {
  const fetchImpl = async () => { throw abortError; };
  const api = createRazorpayClient({ keyId: "k", keySecret: "s" }, fetchImpl as Parameters<typeof createRazorpayClient>[1], 1234);
  await assert.rejects(api.createOrder({ amountPaise: 100, currency: "INR", receipt: "ERP-X" }), (error: unknown) => {
    assert.ok(error instanceof RazorpayApiError);
    assert.equal(error.statusCode, 504);
    assert.equal(error.code, "TIMEOUT");
    assert.match(error.message, /timed out after 1234ms/);
    return true;
  });
});

test("client: a network failure maps to a 502 NETWORK RazorpayApiError", async () => {
  const fetchImpl = async () => { throw new TypeError("fetch failed"); };
  const api = createRazorpayClient({ keyId: "k", keySecret: "s" }, fetchImpl as Parameters<typeof createRazorpayClient>[1]);
  await assert.rejects(api.fetchPayment("pay_1"), (error: unknown) => {
    assert.ok(error instanceof RazorpayApiError);
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, "NETWORK");
    return true;
  });
});
