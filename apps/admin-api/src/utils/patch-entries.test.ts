import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { patchEntries } from "./patch-entries.js";

const productSchema = z.object({
  name: z.string().trim().min(1),
  sku: z.string().trim().min(1),
  barcode: z.string().trim().nullable().optional(),
  category: z.string().trim().min(1).default("Silver"),
  purity: z.string().trim().min(1).default("92.5"),
  gross_weight: z.number().nonnegative().default(0),
  net_weight: z.number().nonnegative().default(0),
  stone_weight: z.number().nonnegative().default(0),
  making_charge: z.number().nonnegative().default(0),
  stone_charge: z.number().nonnegative().default(0),
  other_charge: z.number().nonnegative().default(0),
  hallmark: z.string().trim().nullable().optional(),
  gst_rate: z.number().nonnegative().default(3),
  stock_qty: z.number().int().nonnegative().default(0),
  min_stock_qty: z.number().int().nonnegative().default(5),
  status: z.enum(["Active", "Inactive"]).default("Active"),
});

test("patchEntries returns only keys present in the raw body", () => {
  const raw = { status: "Active" };
  const parsed = productSchema.partial().parse(raw);
  const entries = patchEntries(raw, parsed);
  assert.deepEqual(entries, [["status", "Active"]]);
});

test("patchEntries keeps explicit null clears", () => {
  const raw = { barcode: null };
  const parsed = productSchema.partial().parse(raw);
  const entries = patchEntries(raw, parsed);
  assert.deepEqual(entries, [["barcode", null]]);
});

test("patchEntries excludes schema defaults not sent by the client", () => {
  const raw = {};
  const parsed = productSchema.partial().parse(raw);
  const keys = patchEntries(raw, parsed).map(([k]) => k);
  assert.deepEqual(keys, []);
});

test("patchEntries handles non-object raw body", () => {
  assert.deepEqual(patchEntries(undefined, { status: "Active" }), []);
  assert.deepEqual(patchEntries("x", { status: "Active" }), []);
});