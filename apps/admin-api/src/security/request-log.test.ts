import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { createRequestLog, type RequestLogLogger } from "../middleware/request-log.js";

type Logged = { obj: Record<string, unknown>; msg: string };

function captureLogger(): { calls: Logged[]; log: RequestLogLogger } {
  const calls: Logged[] = [];
  return {
    calls,
    log: { info: (obj, msg) => calls.push({ obj, msg }) },
  };
}

// Minimal Express stand-ins: the middleware only calls res.on("finish", cb)
// (which we trigger immediately) and computes req.id/req.method/req.path.
function fakeRequest(overrides: Partial<Request> = {}): Request {
  return {
    id: "req-123",
    method: "GET",
    path: "/api/health",
    ...overrides,
  } as unknown as Request;
}

function fakeResponse(nextLogsFinish: () => void = () => {}): {
  res: Response;
  finish: () => void;
} {
  let finishCallback: (() => void) | undefined;
  return {
    res: {
      statusCode: 200,
      on: (event: string, cb: () => void) => {
        if (event === "finish") finishCallback = cb;
      },
      ...(({ emit: () => {} }) as object),
    } as unknown as Response,
    finish: () => nextLogsFinish() ?? finishCallback?.(),
  };
}

test("request-log: logs method, path, status, requestId and duration on finish", () => {
  const { calls, log } = captureLogger();
  const middleware = createRequestLog(log);

  const { res, finish } = fakeResponse();
  middleware(fakeRequest(), res, () => {});
  finish();

  assert.equal(calls.length, 1);
  const logged = calls[0];
  assert.ok(logged, "expected exactly one log line");
  assert.equal(logged.msg, "request complete");
  assert.equal(logged.obj.requestId, "req-123");
  assert.equal(logged.obj.method, "GET");
  assert.equal(logged.obj.path, "/api/health");
  assert.equal(logged.obj.status, 200);
  assert.ok(typeof logged.obj.durationMs === "number" && logged.obj.durationMs >= 0);
});

test("request-log: captures the final status code and calls next()", () => {
  const { calls, log } = captureLogger();
  const middleware = createRequestLog(log);

  let nextCalled = false;
  const { res, finish } = fakeResponse();
  (res as { statusCode: number }).statusCode = 503;
  middleware(fakeRequest(), res, () => {
    nextCalled = true;
  });
  finish();

  assert.equal(nextCalled, true);
  const logged503 = calls[0];
  assert.ok(logged503, "expected exactly one log line");
  assert.equal(logged503.obj.status, 503);
});

test("request-log: never logs headers, body, query or client ip", () => {
  const { calls, log } = captureLogger();
  const middleware = createRequestLog(log);

  const { res, finish } = fakeResponse();
  const req = fakeRequest({ headers: { authorization: "Bearer secret-token" } });
  middleware(req, res, () => {});
  finish();

  assert.equal(calls.length, 1);
  const logged = calls[0];
  assert.ok(logged, "expected exactly one log line");
  const keys = Object.keys(logged.obj);
  for (const leaked of ["authorization", "cookie", "token", "body", "query", "ip", "headers"]) {
    assert.ok(!keys.includes(leaked), `access log must not include "${leaked}"`);
  }
  assert.equal(String(logged.obj.path), "/api/health");
});