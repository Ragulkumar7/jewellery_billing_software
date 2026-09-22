import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createLoginRateLimiter } from "../middleware/rate-limit.js";
import { listen, request } from "./helpers.js";

function buildApp(statusForFailure: number, max: number) {
  const app = express();
  app.use(express.json());
  app.post(
    "/login",
    createLoginRateLimiter(60_000, max),
    (req, res) => {
      // "fail" returns 401; "success" returns 200 (allowed but resets the window).
      if (req.body?.ok === true) return res.json({ success: true });
      return res.status(statusForFailure).json({ success: false, message: "Invalid credentials" });
    },
  );
  return app;
}

test("login rate limit: repeated failed attempts are throttled with 429", async () => {
  const server = await listen(buildApp(401, 3));
  try {
    for (let i = 0; i < 3; i += 1) {
      const attempt = await request(server.baseUrl, "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identity: "user@example.com", password: "wrong" }) });
      assert.equal(attempt.status, 401, `attempt ${i + 1} should be allowed`);
    }
    const blocked = await request(server.baseUrl, "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identity: "user@example.com", password: "wrong" }) });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.code, "RATE_LIMITED");
  } finally {
    await server.close();
  }
});

test("login rate limit: a successful login resets the failed-attempt counter", async () => {
  const server = await listen(buildApp(401, 3));
  try {
    const post = (ok: boolean) =>
      request(server.baseUrl, "/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identity: "user@example.com", password: "secret", ok }) });

    assert.equal((await post(false)).status, 401); // 1st failure
    assert.equal((await post(true)).status, 200); // success → reset
    assert.equal((await post(false)).status, 401); // 2nd failure (fresh window)
    assert.equal((await post(false)).status, 401); // 3rd failure
    // The 4th consecutive failure is now blocked (limit 3 in a fresh window).
    const blocked = await post(false);
    assert.equal(blocked.status, 429);
  } finally {
    await server.close();
  }
});
