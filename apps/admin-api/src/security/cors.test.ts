import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { corsAllowlist, resolveAllowedOrigins, isOriginAllowed, DEFAULT_DEV_ORIGINS } from "../middleware/cors.js";
import { listen, request } from "./helpers.js";

const ALLOWED = ["https://app.opalline.in"];

function buildApp(origins: string[]) {
  const app = express();
  app.use(corsAllowlist(origins));
  app.get("/echo", (_req, res) => res.json({ ok: true }));
  return app;
}

test("CORS: allowed production origin is echoed back", async () => {
  const server = await listen(buildApp(ALLOWED));
  try {
    const result = await request(server.baseUrl, "/echo", { headers: { Origin: "https://app.opalline.in" } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("access-control-allow-origin"), "https://app.opalline.in");
  } finally {
    await server.close();
  }
});

test("CORS: disallowed origin is rejected with 403", async () => {
  const server = await listen(buildApp(ALLOWED));
  try {
    const result = await request(server.baseUrl, "/echo", { headers: { Origin: "https://evil.example" } });
    assert.equal(result.status, 403);
    assert.equal(result.body.message, "Origin not allowed by CORS policy");
  } finally {
    await server.close();
  }
});

test("CORS: preflight from allowed origin completes with 204", async () => {
  const server = await listen(buildApp(ALLOWED));
  try {
    const result = await request(server.baseUrl, "/echo", {
      method: "OPTIONS",
      headers: { Origin: "https://app.opalline.in", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(result.status, 204);
    assert.equal(result.headers.get("access-control-allow-origin"), "https://app.opalline.in");
    assert.ok(result.headers.get("access-control-allow-methods")?.includes("POST"));
  } finally {
    await server.close();
  }
});

test("CORS: preflight from disallowed origin is rejected", async () => {
  const server = await listen(buildApp(ALLOWED));
  try {
    const result = await request(server.baseUrl, "/echo", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    assert.equal(result.status, 403);
  } finally {
    await server.close();
  }
});

test("CORS: request without an Origin header is allowed through (no CORS headers)", async () => {
  const server = await listen(buildApp(ALLOWED));
  try {
    const result = await request(server.baseUrl, "/echo");
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("access-control-allow-origin"), null);
  } finally {
    await server.close();
  }
});

test("CORS: development defaults allow the local Vite origins", () => {
  const origins = resolveAllowedOrigins(undefined, "development");
  for (const dev of DEFAULT_DEV_ORIGINS) assert.ok(origins.includes(dev), `${dev} should be allowed by default in development`);
  assert.ok(isOriginAllowed("http://localhost:5173", origins));
  assert.ok(!isOriginAllowed("http://localhost:9999", origins));
});

test("CORS: multiple configured origins are parsed and trailing slashes normalized", () => {
  const origins = resolveAllowedOrigins(" https://a.example, https://b.example/ , https://a.example ", "production");
  assert.deepEqual(origins, ["https://a.example", "https://b.example"]);
});

test("CORS: missing production configuration resolves to an empty allowlist (fail closed)", () => {
  const origins = resolveAllowedOrigins(undefined, "production");
  assert.equal(origins.length, 0);
  assert.ok(!isOriginAllowed("https://anything.example", origins));
  // Non-browser (no Origin) traffic is still permitted.
  assert.ok(isOriginAllowed(undefined, origins));
});
