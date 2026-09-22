import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import express from "express";
import { verifyShopifyWebhookSignature, shopifyWebhookRouter } from "../routes/shopify.js";
import { listen, request } from "./helpers.js";

const SECRET = "shpss_test_secret_123";
const payload = Buffer.from(JSON.stringify({ id: 123, title: "Ring" }), "utf8");

function sign(body: Buffer, secret: string): string {
  return createHmac("sha256", secret).update(body).digest("base64");
}

test("webhook: valid HMAC signature is accepted", () => {
  const valid = sign(payload, SECRET);
  assert.equal(verifyShopifyWebhookSignature(payload, valid, SECRET), true);
});

test("webhook: tampered body is rejected", () => {
  const valid = sign(payload, SECRET);
  const tampered = Buffer.from(JSON.stringify({ id: 999, title: "Evil" }), "utf8");
  assert.equal(verifyShopifyWebhookSignature(tampered, valid, SECRET), false);
});

test("webhook: wrong secret / wrong signature are rejected", () => {
  assert.equal(verifyShopifyWebhookSignature(payload, sign(payload, "other-secret"), SECRET), false);
  assert.equal(verifyShopifyWebhookSignature(payload, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=", SECRET), false);
});

test("webhook: missing signature, secret or body fails closed", () => {
  assert.equal(verifyShopifyWebhookSignature(payload, undefined, SECRET), false);
  assert.equal(verifyShopifyWebhookSignature(payload, sign(payload, SECRET), undefined), false);
  assert.equal(verifyShopifyWebhookSignature(undefined, sign(payload, SECRET), SECRET), false);
  assert.equal(verifyShopifyWebhookSignature(Buffer.alloc(0), sign(Buffer.alloc(0), SECRET), SECRET), false);
});

test("webhook route: rejects a request with an invalid signature (401) before touching handlers", async () => {
  // The webhook secret is read from the environment at request time; the local
  // .env is loaded by @repo/config/env, so set the secret explicitly.
  const previous = process.env.SHOPIFY_WEBHOOK_SECRET;
  process.env.SHOPIFY_WEBHOOK_SECRET = SECRET;
  try {
    const app = express();
    // Mirror the production raw-body capture so the signature check can run.
    app.use(express.json({ verify: (req, _res, buffer) => { (req as any).rawBody = Buffer.from(buffer); } }));
    app.use(shopifyWebhookRouter);
    const server = await listen(app);
    try {
      const bad = await request(server.baseUrl, "/customers/update", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-shopify-hmac-sha256": "dGVzdA==" },
        body: JSON.stringify({ id: 1 }),
      });
      assert.equal(bad.status, 401);

      // A request without any signature header is also rejected.
      const noSig = await request(server.baseUrl, "/customers/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1 }),
      });
      assert.equal(noSig.status, 401);
    } finally {
      await server.close();
    }
  } finally {
    if (previous === undefined) delete process.env.SHOPIFY_WEBHOOK_SECRET;
    else process.env.SHOPIFY_WEBHOOK_SECRET = previous;
  }
});
