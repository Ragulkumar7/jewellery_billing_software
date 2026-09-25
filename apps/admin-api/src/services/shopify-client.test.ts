import { test } from "node:test";
import assert from "node:assert/strict";
import { createShopifyClient, ShopifyApiError } from "@repo/shopify";

const CONFIG = { storeDomain: "test-store.myshopify.com", accessToken: "shpat_test", apiVersion: "2026-07", timeoutMs: 1234 };

type FetchArgs = { url: string; init: RequestInit | undefined };

// A fake of the global fetch that records the URL + signal and answers with a
// real Response so the client's status/header/text handling is exercised.
function fakeFetch(responder: (args: FetchArgs) => Promise<Response>) {
  const calls: FetchArgs[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return responder({ url, init });
  };
  return { calls, fetchImpl };
}

const graphqlOk = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200, headers: { "Content-Type": "application/json" } });

const abortError = new DOMException("The operation was aborted.", "AbortError");

test("client: returns parsed data on a successful GraphQL response and passes a signal", async () => {
  const { calls, fetchImpl } = fakeFetch(async () => graphqlOk({ shop: { name: "Opal Line" } }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  const data = await client.query<{ shop: { name: string } }>("query ShopStatus { shop { name } }");
  assert.equal(data.shop.name, "Opal Line");
  assert.ok(calls[0]?.init?.signal instanceof AbortSignal, "every request must carry an AbortSignal for the configured timeout");
  assert.ok(calls[0]?.url.includes("graphql.json"), "requests go to the Shopify Admin GraphQL endpoint");
});

test("client: non-JSON error body still yields a classified ShopifyApiError", async () => {
  const { fetchImpl } = fakeFetch(async () => new Response("502 Bad Gateway", { status: 502 }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("mutation X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.status, 502);
    assert.equal(error.retryable, true);
    assert.match(error.message, /Shopify API returned 502/);
    return true;
  });
});

test("client: 401 is classified non-retryable", async () => {
  const { fetchImpl } = fakeFetch(async () => new Response(JSON.stringify({ errors: [{ message: "Unauthorized" }] }), { status: 401 }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.status, 401);
    assert.equal(error.retryable, false);
    assert.match(error.message, /Unauthorized/);
    return true;
  });
});

test("client: 429 with Retry-After surfaces retryable + retryAfterMs", async () => {
  const { fetchImpl } = fakeFetch(async () => new Response(JSON.stringify({ errors: [{ message: "Throttled" }] }), { status: 429, headers: { "Retry-After": "5" } }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.status, 429);
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfterMs, 5000);
    return true;
  });
});

test("client: GraphQL throttling reported under HTTP 200 is retryable", async () => {
  const { fetchImpl } = fakeFetch(async () => new Response(JSON.stringify({ errors: [{ message: "Throttled" }] }), { status: 200 }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.status, 200);
    assert.equal(error.retryable, true);
    assert.match(error.message, /Throttled/);
    return true;
  });
});

test("client: non-throttle GraphQL errors under HTTP 200 are non-retryable", async () => {
  const { fetchImpl } = fakeFetch(async () => new Response(JSON.stringify({ errors: [{ message: "Field 'x' doesn't exist" }] }), { status: 200 }));
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.status, 200);
    assert.equal(error.retryable, false);
    assert.match(error.message, /doesn't exist/);
    return true;
  });
});

test("client: an aborted (timed-out) request becomes a retryable timeout error", async () => {
  const { fetchImpl } = fakeFetch(async () => { throw abortError; });
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.retryable, true);
    assert.match(error.message, /timed out after 1234ms/);
    return true;
  });
});

test("client: a network failure becomes a retryable reachability error", async () => {
  const { fetchImpl } = fakeFetch(async () => { throw new TypeError("fetch failed"); });
  const client = createShopifyClient(CONFIG, fetchImpl);
  await assert.rejects(client.query<never>("query X { x }"), (error: unknown) => {
    assert.ok(error instanceof ShopifyApiError);
    assert.equal(error.retryable, true);
    assert.match(error.message, /Failed to reach Shopify/);
    return true;
  });
});