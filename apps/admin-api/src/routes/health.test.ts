import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { createHealthRouter, type DatabaseHealthCheck } from "./health.js";

// Pull the handlers out of the router so they can be exercised with the same
// fake req/res style used by the other route tests (no live server needed).
function findHandler(router: ReturnType<typeof createHealthRouter>, path: string) {
  const stack = (router as unknown as { stack: Array<{ route: { path: string; stack: Array<{ handle: unknown }> } }> }).stack;
  const layer = stack.find((entry) => entry.route?.path === path);
  assert.ok(layer, `router must expose a handler for ${path}`);
  const [handler] = layer.route.stack;
  assert.ok(handler, `router must expose a handler for ${path}`);
  return handler.handle as (req: Request, res: Response) => Promise<void> | void;
}

function fakeResponse() {
  const capture: { status: number; body: unknown; res: unknown } = { status: 200, body: null, res: undefined as unknown };
  const res = {
    json: (body: unknown) => {
      capture.body = body;
      return body;
    },
    status: (code: number) => {
      capture.status = code;
      return res;
    },
  } as unknown as Response;
  capture.res = res;
  return { capture, res };
}

const fakeRequest = {} as Request;

test("health: liveness always returns 200 ok without probing dependencies", async () => {
  // Even when the database is down, liveness stays 200 — the process is alive.
  const dbDown: DatabaseHealthCheck = async () => false;
  const router = createHealthRouter(dbDown);
  const handler = findHandler(router, "/health");
  const { res, capture } = fakeResponse();

  await handler(fakeRequest, res);

  assert.equal(capture.status, 200);
  assert.deepEqual(capture.body, { success: true, data: { status: "ok" } });
});

test("health: readiness returns 200 ok when the database is reachable", async () => {
  const check = async () => true;
  const router = createHealthRouter(check);
  const handler = findHandler(router, "/health/ready");
  const { res, capture } = fakeResponse();

  await handler(fakeRequest, res);

  assert.equal(capture.status, 200);
  assert.deepEqual(capture.body, { success: true, data: { status: "ok" } });
});

test("health: readiness returns 503 when the database is unavailable", async () => {
  const check = async () => false;
  const router = createHealthRouter(check);
  const handler = findHandler(router, "/health/ready");
  const { res, capture } = fakeResponse();

  await handler(fakeRequest, res);

  assert.equal(capture.status, 503);
  assert.equal((capture.body as { success: boolean }).success, false);
  assert.equal((capture.body as { code: string }).code, "SERVICE_UNAVAILABLE");
});

test("health: readiness treats a throwing database check as unavailable (never 500)", async () => {
  const check: DatabaseHealthCheck = async () => {
    throw new Error("connection refused");
  };
  const router = createHealthRouter(check);
  const handler = findHandler(router, "/health/ready");
  const { res, capture } = fakeResponse();

  await handler(fakeRequest, res);

  assert.equal(capture.status, 503);
  assert.equal((capture.body as { code: string }).code, "SERVICE_UNAVAILABLE");
});

test("health: readiness response never exposes connection details or raw errors", async () => {
  const check: DatabaseHealthCheck = async () => {
    throw new Error("postgresql://user:secretpw@db.example.com:5432/railway");
  };
  const router = createHealthRouter(check);
  const handler = findHandler(router, "/health/ready");
  const { res, capture } = fakeResponse();

  await handler(fakeRequest, res);

  const body = JSON.stringify(capture.body);
  assert.ok(!body.includes("secretpw"), "readiness must not leak database credentials");
  assert.ok(!body.includes("db.example.com"), "readiness must not leak connection host");
});