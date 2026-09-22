import { test } from "node:test";
import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";
import { errorHandler } from "../middleware/error-handler.js";
import { badRequest, notFound, conflict } from "../middleware/http-error.js";

type FakeResponse = Response & {
  calls: { status: number; body: any }[];
};

function makeRes(): FakeResponse {
  const calls: { status: number; body: any }[] = [];
  const res = {
    headersSent: false,
    status(code: number) {
      calls.push({ status: code, body: undefined });
      return this;
    },
    json(body: any) {
      if (!calls.length) calls.push({ status: 200, body: undefined });
      const last = calls[calls.length - 1]!;
      last.body = body;
      return this;
    },
    calls,
  } as unknown as FakeResponse;
  return res;
}

const req = { id: "test-request-id" } as Request;
const next = (() => undefined) as NextFunction;

function withEnv(nodeEnv: string | undefined, fn: () => void) {
  const previous = process.env.NODE_ENV;
  if (nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = nodeEnv;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

test("error handler: HttpError business errors keep their status and safe message in production", () => {
  withEnv("production", () => {
    const res = makeRes();
    errorHandler(badRequest("Insufficient stock for Ring X"), req, res, next);
    assert.equal(res.calls[0]!.status, 400);
    assert.equal(res.calls[0]!.body.message, "Insufficient stock for Ring X");
    assert.equal(res.calls[0]!.body.code, "BAD_REQUEST");
  });
});

test("error handler: 404 HttpError returns NOT_FOUND", () => {
  const res = makeRes();
  errorHandler(notFound("Invoice not found"), req, res, next);
  assert.equal(res.calls[0]!.status, 404);
  assert.equal(res.calls[0]!.body.message, "Invoice not found");
  assert.equal(res.calls[0]!.body.code, "NOT_FOUND");
});

test("error handler: conflict HttpError returns 409", () => {
  const res = makeRes();
  errorHandler(conflict("Invoice is already Cancelled"), req, res, next);
  assert.equal(res.calls[0]!.status, 409);
});

test("error handler: production hides raw internal error messages and returns request id", () => {
  withEnv("production", () => {
    const res = makeRes();
    const leaky = new Error("postgres://user:secret@db.internal:5432/opal line 42: relation \"customers\" does not exist");
    errorHandler(leaky, req, res, next);
    assert.equal(res.calls[0]!.status, 500);
    assert.equal(res.calls[0]!.body.message, "Internal server error");
    assert.equal(res.calls[0]!.body.requestId, "test-request-id");
    assert.ok(!JSON.stringify(res.calls[0]!.body).includes("postgres"));
    assert.ok(!JSON.stringify(res.calls[0]!.body).includes("customers"));
  });
});

test("error handler: development/test still returns the raw message for debugging", () => {
  withEnv("test", () => {
    const res = makeRes();
    errorHandler(new Error("helpful local detail"), req, res, next);
    assert.equal(res.calls[0]!.status, 500);
    assert.equal(res.calls[0]!.body.message, "helpful local detail");
  });
});

test("error handler: body-parser style errors keep their status with a safe generic message", () => {
  withEnv("production", () => {
    const res = makeRes();
    const parseError = Object.assign(new Error("Unexpected token < in JSON"), { type: "entity.parse.failed", status: 400 });
    errorHandler(parseError, req, res, next);
    assert.equal(res.calls[0]!.status, 400);
    assert.equal(res.calls[0]!.body.message, "Malformed request body");

    const tooLarge = Object.assign(new Error("request entity too large"), { type: "entity.too.large", status: 413 });
    const res2 = makeRes();
    errorHandler(tooLarge, req, res2, next);
    assert.equal(res2.calls[0]!.status, 413);
    assert.equal(res2.calls[0]!.body.message, "Request body too large");
    assert.equal(res2.calls[0]!.body.code, "PAYLOAD_TOO_LARGE");
  });
});

test("error handler: pg duplicate-key errors map to 409 without leaking constraint details", () => {
  withEnv("production", () => {
    const res = makeRes();
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "products_sku_key"'), { code: "23505" });
    errorHandler(pgError, req, res, next);
    assert.equal(res.calls[0]!.status, 409);
    assert.equal(res.calls[0]!.body.message, "A record with the same unique value already exists");
    assert.ok(!JSON.stringify(res.calls[0]!.body).includes("products_sku_key"));
  });
});

test("error handler: invalid uuid pg errors map to 400 without leaking query text", () => {
  withEnv("production", () => {
    const res = makeRes();
    const pgError = Object.assign(new Error('invalid input syntax for type uuid: "abc"'), { code: "22P02" });
    errorHandler(pgError, req, res, next);
    assert.equal(res.calls[0]!.status, 400);
    assert.equal(res.calls[0]!.body.message, "Invalid or malformed identifier");
  });
});

test("error handler: does not double-respond when headers were already sent", () => {
  const res = makeRes();
  res.headersSent = true;
  errorHandler(new Error("late failure"), req, res, next);
  assert.equal(res.calls.length, 0);
});
