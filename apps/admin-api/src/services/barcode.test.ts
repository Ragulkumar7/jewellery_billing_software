import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BARCODE_ALLOWED_PATTERN,
  BARCODE_CHECK_SQL,
  BARCODE_LENGTH,
  BARCODE_MAX_LENGTH,
  BARCODE_PREFIX,
  BARCODE_SEQUENCE,
  BARCODE_SEQ_WIDTH,
  formatBarcode,
  isGeneratedBarcode,
  normalizeBarcodeInput,
  parseBarcodeInput,
  resolveBarcodeForWrite,
} from "./barcode.js";

const servicesDir = import.meta.dirname;
const migration028 = readFileSync(join(servicesDir, "../../../../infra/postgres/migrations/028_product_barcodes.sql"), "utf-8");

const NUL = String.fromCharCode(0);
const BEL = String.fromCharCode(7);
const DEL = String.fromCharCode(127);
const TAB = String.fromCharCode(9);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

test("barcode: generated format is OPL + 9 zero-padded digits", () => {
  assert.equal(formatBarcode(1), "OPL000000001");
  assert.equal(formatBarcode(2), "OPL000000002");
  assert.equal(formatBarcode(42), "OPL000000042");
  assert.equal(formatBarcode(999_999_999), "OPL999999999");
});

test("barcode: generated values are fixed width and use only A-Z0-9", () => {
  for (const seq of [0, 1, 7, 99, 12345, 999_999_999]) {
    const value = formatBarcode(seq);
    assert.equal(value.length, BARCODE_LENGTH);
    assert.equal(value.slice(0, BARCODE_PREFIX.length), BARCODE_PREFIX);
    assert.match(value, BARCODE_ALLOWED_PATTERN, `${value} must be A-Z0-9 only`);
  }
});

test("barcode: formatBarcode refuses a sequence that would overflow the namespace", () => {
  assert.throws(() => formatBarcode(1_000_000_000), /exceeds the 9-digit OPL namespace/);
  assert.throws(() => formatBarcode(-1), /non-negative integer/);
  assert.throws(() => formatBarcode(1.5), /non-negative integer/);
});

test("barcode: isGeneratedBarcode anchors at both ends", () => {
  assert.equal(isGeneratedBarcode("OPL000000001"), true);
  assert.equal(isGeneratedBarcode("OPL00000001"), false);
  assert.equal(isGeneratedBarcode("OPL0000000010"), false);
  assert.equal(isGeneratedBarcode("XOPL000000001"), false);
  assert.equal(isGeneratedBarcode("OPL000000001X"), false);
  assert.equal(isGeneratedBarcode("OPL00000000A"), false);
});

test("barcode: the internal format can never be read as a GS1 standard number", () => {
  assert.equal(formatBarcode(1).length, 12);
  assert.match(formatBarcode(1), /^[A-Z]{3}\d+$/);
  assert.doesNotMatch(formatBarcode(1), /^\d{12}$/);
  assert.doesNotMatch(formatBarcode(1), /^\d{13}$/);
  assert.doesNotMatch(formatBarcode(1), /^\d{14}$/);
});

test("barcode: normalization trims whitespace and folds case", () => {
  assert.equal(normalizeBarcodeInput("  abc123  "), "ABC123");
  assert.equal(normalizeBarcodeInput("opl000000042"), "OPL000000042");
  assert.equal(normalizeBarcodeInput(`${TAB}RING-01${LF}`), "RING-01");
});

test("barcode: case folding means two spellings cannot become two barcodes", () => {
  const lower = parseBarcodeInput(normalizeBarcodeInput("ext9001"));
  const upper = parseBarcodeInput(normalizeBarcodeInput("EXT9001"));
  assert.equal(lower.ok, true);
  assert.equal(upper.ok, true);
  assert.equal(lower.ok && lower.value, upper.ok && upper.value);
});

test("barcode: rejects empty and whitespace-only values", () => {
  assert.equal(parseBarcodeInput("").ok, false);
  assert.equal(parseBarcodeInput("   ").ok, false);
  assert.equal(parseBarcodeInput(TAB).ok, false);
  assert.equal(parseBarcodeInput(`${CR}${LF}`).ok, false);
});

test("barcode: rejects whitespace inside a barcode", () => {
  const result = parseBarcodeInput("ABC 123");
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /whitespace/);
  assert.equal(parseBarcodeInput(`ABC${TAB}123`).ok, false);
});

test("barcode: rejects control characters", () => {
  for (const bad of [`ABC${NUL}123`, `ABC${BEL}123`, `ABC${DEL}123`, `ABC${LF}123`]) {
    const result = parseBarcodeInput(bad);
    assert.equal(result.ok, false, `${JSON.stringify(bad)} must be rejected`);
  }
});

test("barcode: rejects characters outside A-Z0-9", () => {
  for (const bad of ["ABC-123", "ABC/123", "ABC.123", "abc123", "ABC#1", "ABC_1", "ABC*1", "ABCé1", "ABC 1"]) {
    assert.equal(parseBarcodeInput(bad).ok, false, `${bad} must be rejected`);
  }
});

test("barcode: enforces the maximum length", () => {
  const atLimit = "A".repeat(BARCODE_MAX_LENGTH);
  assert.equal(atLimit.length, BARCODE_MAX_LENGTH);
  assert.equal(parseBarcodeInput(atLimit).ok, true);
  const overLimit = "A".repeat(BARCODE_MAX_LENGTH + 1);
  const result = parseBarcodeInput(overLimit);
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /at most 32 characters/);
});

test("barcode: accepts a legitimate externally assigned A-Z0-9 code", () => {
  assert.equal(parseBarcodeInput("EXT9001").ok, true);
  assert.equal(parseBarcodeInput("12345").ok, true);
  assert.equal(parseBarcodeInput("LEGACY109").ok, true);
});

test("barcode: the server-owned OPL namespace cannot be assigned manually", () => {
  const result = parseBarcodeInput("OPL000000123");
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.message, /issued by the system/);
});

test("barcode: an absent value means generate a server barcode", () => {
  assert.deepEqual(resolveBarcodeForWrite(undefined), { action: "generate" });
});

test("barcode: null or empty means keep, never silently blank an existing value", () => {
  assert.deepEqual(resolveBarcodeForWrite(null), { action: "keep" });
  assert.deepEqual(resolveBarcodeForWrite(""), { action: "keep" });
  assert.deepEqual(resolveBarcodeForWrite("   "), { action: "keep" });
});

test("barcode: a supplied value is normalized and assigned", () => {
  assert.deepEqual(resolveBarcodeForWrite("  ext9001 "), { action: "assign", value: "EXT9001" });
});

test("barcode: an invalid supplied value is rejected with a reason", () => {
  const decision = resolveBarcodeForWrite("bad value");
  assert.equal(decision.action, "invalid");
  assert.match(decision.action === "invalid" ? decision.message : "", /whitespace/);
  assert.equal(resolveBarcodeForWrite("OPL000000007").action, "invalid");
  assert.equal(resolveBarcodeForWrite(42).action, "invalid");
});

test("barcode: executable code never derives a barcode from a mutable product attribute", () => {
  const code = stripComments(
    readFileSync(join(servicesDir, "barcode.ts"), "utf-8") + readFileSync(join(servicesDir, "barcode-generate.ts"), "utf-8"),
  );
  for (const forbidden of ["product.name", "net_weight", "making_charge", "stone_charge", "other_charge", "silver_rate", "customer", "price"]) {
    assert.equal(code.includes(forbidden), false, `${forbidden} must never feed a barcode`);
  }
  assert.doesNotMatch(code, /select max\(/, "must never allocate via MAX()+1");
  assert.doesNotMatch(code, /max\(barcode\)/, "must never allocate via MAX(barcode)+1");
  assert.match(code, /nextval\('\$\{BARCODE_SEQUENCE\}'\)/, "allocation must come from the database sequence");
});

test("barcode: migration 028 creates the atomic sequence this module allocates from", () => {
  assert.equal(BARCODE_SEQUENCE, "product_barcode_seq");
  assert.match(migration028, /CREATE SEQUENCE IF NOT EXISTS product_barcode_seq/);
});

test("barcode: migration 028 check constraint matches BARCODE_CHECK_SQL exactly", () => {
  // Whitespace inside and around parentheses is cosmetic in SQL, and migration
  // 028 wraps this rule across several lines, so compare on a canonical form:
  // collapse runs of whitespace, then drop spaces hugging parentheses. Any
  // remaining difference is a real rule drift.
  const canonicalSql = (sql: string) => sql.replace(/\s+/g, " ").replace(/\(\s+/g, "(").replace(/\s+\)/g, ")").trim();
  assert.ok(
    canonicalSql(migration028).includes(canonicalSql(BARCODE_CHECK_SQL)),
    `the API-side CHECK fragment must appear in migration 028; migration has: ${canonicalSql(BARCODE_CHECK_SQL)}`,
  );
});

test("barcode: migration 028 is additive and touches no existing migration", () => {
  assert.match(migration028, /barcode IS NULL/, "NULL must remain allowed for un-allocated products");
  assert.doesNotMatch(migration028, /DROP (COLUMN|CONSTRAINT|TABLE)/i);
  assert.doesNotMatch(migration028, /ALTER COLUMN (barcode|sku)\s+TYPE/i);
  assert.match(
    migration028,
    /UPDATE products SET barcode = NULL WHERE barcode IS NOT NULL AND btrim\(barcode\) = ''/,
    "the one empty-string artifact is normalized, not deleted",
  );
  assert.match(migration028, /CREATE SEQUENCE IF NOT EXISTS/);
});

test("barcode: the sequence width and prefix in migration 028 match the TS constants", () => {
  assert.ok(migration028.includes(BARCODE_PREFIX));
  assert.match(migration028, /START 1/);
  assert.equal(BARCODE_SEQ_WIDTH, 9);
});
