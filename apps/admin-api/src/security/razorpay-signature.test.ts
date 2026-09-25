import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createRazorpayClient,
  paiseToRupees,
  rupeesToPaise,
  verifyPaymentSignature,
  verifyWebhookSignature,
  RazorpayApiError,
} from "../services/razorpay.js";

const SECRET = "rzp_test_secret_key_value_123";

function paymentSignature(orderId: string, paymentId: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
}

// ---------- money conversion ----------

test("rupeesToPaise converts rupees to the smallest unit (paise)", () => {
  assert.equal(rupeesToPaise(0), 0);
  assert.equal(rupeesToPaise(1), 100);
  assert.equal(rupeesToPaise(10300), 1_030_000);
  assert.equal(rupeesToPaise(99.99), 9999);
  assert.equal(rupeesToPaise(-5), 0);
});

test("paiseToRupees converts back to a 2-decimal rupee amount", () => {
  assert.equal(paiseToRupees(1_030_000), 10300);
  assert.equal(paiseToRupees(9999), 99.99);
});

// ---------- checkout payment signature ----------

test("payment signature: valid signature verifies", () => {
  const valid = paymentSignature("order_1", "pay_1");
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_1", signature: valid, secret: SECRET }), true);
});

test("payment signature: tampered order id is rejected", () => {
  const valid = paymentSignature("order_1", "pay_1");
  assert.equal(verifyPaymentSignature({ orderId: "order_evil", paymentId: "pay_1", signature: valid, secret: SECRET }), false);
});

test("payment signature: wrong payment id is rejected", () => {
  const valid = paymentSignature("order_1", "pay_1");
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_2", signature: valid, secret: SECRET }), false);
});

test("payment signature: malformed / wrong-secret / missing inputs fail closed", () => {
  const valid = paymentSignature("order_1", "pay_1");
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_1", signature: "not-hex-at-all", secret: SECRET }), false);
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_1", signature: valid, secret: "wrong-secret" }), false);
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_1", signature: undefined, secret: SECRET }), false);
  assert.equal(verifyPaymentSignature({ orderId: "", paymentId: "pay_1", signature: valid, secret: SECRET }), false);
  assert.equal(verifyPaymentSignature({ orderId: "order_1", paymentId: "pay_1", signature: valid, secret: undefined }), false);
});

// ---------- webhook signature ----------

function webhookSignature(body: Buffer, secret = SECRET): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

test("webhook signature: valid signature over the raw body verifies", () => {
  const body = Buffer.from(JSON.stringify({ event: "payment.captured" }), "utf8");
  assert.equal(verifyWebhookSignature({ rawBody: body, signature: webhookSignature(body), secret: SECRET }), true);
});

test("webhook signature: tampered body is rejected", () => {
  const body = Buffer.from(JSON.stringify({ event: "payment.captured", amount: 100 }), "utf8");
  const tampered = Buffer.from(JSON.stringify({ event: "payment.captured", amount: 999999 }), "utf8");
  assert.equal(verifyWebhookSignature({ rawBody: tampered, signature: webhookSignature(body), secret: SECRET }), false);
});

test("webhook signature: wrong secret, garbage signature, empty body, missing secret fail closed", () => {
  const body = Buffer.from(JSON.stringify({ event: "payment.captured" }), "utf8");
  assert.equal(verifyWebhookSignature({ rawBody: body, signature: webhookSignature(body, "other"), secret: SECRET }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signature: "deadbeef", secret: SECRET }), false);
  assert.equal(verifyWebhookSignature({ rawBody: Buffer.alloc(0), signature: webhookSignature(Buffer.alloc(0)), secret: SECRET }), false);
  assert.equal(verifyWebhookSignature({ rawBody: body, signature: webhookSignature(body), secret: undefined }), false);
  assert.equal(verifyWebhookSignature({ rawBody: undefined, signature: webhookSignature(body), secret: SECRET }), false);
});

// ---------- REST client ----------

function fakeFetch(status: number, body: unknown, captured: { url?: string; init?: any }) {
  return async (url: string, init?: any) => {
    captured.url = url;
    captured.init = init;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    };
  };
}

test("client: createOrder POSTs to /v1/orders with basic auth and the amount in paise", async () => {
  const captured: { url?: string; init?: any } = {};
  const client = createRazorpayClient({ keyId: "rzp_test_key", keySecret: "rzp_test_secret" }, fakeFetch(200, { id: "order_R1", amount: 1030000, currency: "INR", status: "created" }, captured));
  const order = await client.createOrder({ amountPaise: 1_030_000, currency: "INR", receipt: "ERP-SI-2026-1001", notes: { invoiceId: "inv-1" } });
  assert.equal(order.id, "order_R1");
  assert.equal(captured.url, "https://api.razorpay.com/v1/orders");
  assert.equal(captured.init?.method, "POST");
  const expectedAuth = `Basic ${Buffer.from("rzp_test_key:rzp_test_secret", "utf8").toString("base64")}`;
  assert.equal(captured.init?.headers?.Authorization, expectedAuth);
  const sent = JSON.parse(captured.init?.body ?? "{}");
  assert.equal(sent.amount, 1_030_000);
  assert.equal(sent.currency, "INR");
  assert.equal(sent.receipt, "ERP-SI-2026-1001");
  assert.deepEqual(sent.notes, { invoiceId: "inv-1" });
});

test("client: a Razorpay error response surfaces its description without any secret", async () => {
  const captured: { url?: string; init?: any } = {};
  const client = createRazorpayClient({ keyId: "k", keySecret: "s" }, fakeFetch(400, { error: { code: "BAD_REQUEST_ERROR", description: "amount is invalid" } }, captured));
  await assert.rejects(client.createOrder({ amountPaise: 0, currency: "INR", receipt: "x" }), (error: unknown) => {
    assert.ok(error instanceof RazorpayApiError);
    assert.match(error.message, /amount is invalid/);
    assert.equal(JSON.stringify(captured.init?.headers?.Authorization).includes("rzp_test_secret"), false);
    return true;
  });
});

test("client: fetchPayment returns null on 404 and the payment on success", async () => {
  const captured: { url?: string; init?: any } = {};
  const missing = createRazorpayClient({ keyId: "k", keySecret: "s" }, fakeFetch(404, { error: { description: "not found" } }, captured));
  assert.equal(await missing.fetchPayment("pay_absent"), null);

  const found = createRazorpayClient({ keyId: "k", keySecret: "s" }, fakeFetch(200, { id: "pay_1", order_id: "order_1", amount: 1000, currency: "INR", status: "captured" }, captured));
  const payment = await found.fetchPayment("pay_1");
  assert.equal(payment?.id, "pay_1");
  assert.equal(payment?.status, "captured");
});
