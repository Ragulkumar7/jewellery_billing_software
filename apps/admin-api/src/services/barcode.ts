// ---------------------------------------------------------------------------
// Internal product barcodes — server-authoritative Code 128 identifiers.
//
// A barcode in this system is an IDENTIFIER, not a secret and not a
// commercial-standard number. It is rendered and scanned with Code 128, and it
// must never be confused with a GS1 identifier: the business is not an
// authorised issuing body, so this module never produces (and never validates
// as) an EAN-13, UPC-A, ISBN or GTIN. `OPL` + 9 digits is 12 characters, so it
// cannot collide with the 8/12/13/14-digit standard namespaces a scanner might
// otherwise resolve, and the `OPL` prefix makes an internal code visually
// obvious as such on a printed label.
//
// Format: `OPL` + 9 zero-padded digits, e.g. OPL000000001 (12 chars).
// Why a fixed width: labels render predictably, the value sorts naturally, and
// the length check in the DB constraint can be exact.
//
// Stability contract: a barcode is bound to the SKU it was allocated to and to
// nothing else. It is NOT derived from the product name, price, silver rate,
// making charge, stone charge, weight or any customer data, so it survives
// every ordinary product/pricing/rate/stock change. Nothing in this module
// regenerates or rewrites a barcode; replacement is a separate, audited,
// permission-gated operation (PUT /api/products/:id/barcode).
//
// Everything here is pure — no database, no I/O — so the format and the
// validation rules are unit-testable in isolation and shared verbatim by the
// API routes, the bulk generator and the CLI.
// ---------------------------------------------------------------------------

/** Namespace prefix reserved for server-generated barcodes. */
export const BARCODE_PREFIX = "OPL";

/** Zero-padded digit width of the generated sequence portion. */
export const BARCODE_SEQ_WIDTH = 9;

/** Full length of a generated barcode: "OPL" + 9 digits. */
export const BARCODE_LENGTH = BARCODE_PREFIX.length + BARCODE_SEQ_WIDTH;

/**
 * Upper bound for any stored barcode (generated or externally assigned).
 * Matches the `char_length(barcode) BETWEEN 1 AND 32` half of the
 * `products_barcode_format_check` constraint in migration 028. Generated values
 * are exactly 12; the headroom exists so a legitimately assigned external
 * barcode can live in the same column.
 */
export const BARCODE_MAX_LENGTH = 32;

/** Postgres sequence backing the atomic allocator (migration 028). */
export const BARCODE_SEQUENCE = "product_barcode_seq";

/** Exact-match regexp for a generated barcode. Anchored: no partial matches. */
export const GENERATED_BARCODE_PATTERN = `^${BARCODE_PREFIX}\\d{${BARCODE_SEQ_WIDTH}}$`;

/**
 * The character set accepted for ANY stored barcode, mirrored verbatim by the
 * `barcode ~ '^[A-Z0-9]+$'` half of the DB check constraint. Uppercase
 * A-Z0-9 only: no whitespace (so nothing can smuggle an inner space), no
 * control characters, no lowercase (scanners and label printers are
 * case-ambiguous on many Code 128 configurations) and no punctuation.
 */
export const BARCODE_ALLOWED_PATTERN = /^[A-Z0-9]+$/;

/**
 * The exact SQL fragment used by migration 028 for the format constraint, kept
 * here so the API rules and the database rule cannot silently drift apart — the
 * test suite asserts the two stay in sync.
 */
export const BARCODE_CHECK_SQL = "barcode IS NULL OR (barcode = btrim(barcode) AND char_length(barcode) BETWEEN 1 AND 32 AND barcode ~ '^[A-Z0-9]+$')";

/** True when `value` is exactly a well-formed server-generated barcode. */
export function isGeneratedBarcode(value: string): boolean {
  return new RegExp(GENERATED_BARCODE_PATTERN).test(value);
}

/**
 * Render a sequence number as a generated barcode.
 *
 * Pure formatting only — the caller is responsible for having obtained `seq`
 * from the database sequence. The sequence is bounded to 9 digits; beyond that
 * the value would stop matching the generated pattern and stop being
 * recognisable as internal, so this refuses rather than emitting a 13-character
 * code that could be mistaken for something else.
 */
export function formatBarcode(seq: number | bigint): string {
  const digits = String(seq);
  if (!/^\d+$/.test(digits)) throw new Error(`Barcode sequence must be a non-negative integer, received ${seq}`);
  if (digits.length > BARCODE_SEQ_WIDTH) {
    throw new Error(`Barcode sequence ${digits} exceeds the ${BARCODE_SEQ_WIDTH}-digit ${BARCODE_PREFIX} namespace`);
  }
  return `${BARCODE_PREFIX}${digits.padStart(BARCODE_SEQ_WIDTH, "0")}`;
}

/**
 * Trim and case-fold a caller-supplied barcode into the canonical stored form.
 *
 * Trimming is unconditional. Case folding to uppercase is applied to
 * manually supplied values so "opl000000042" and "OPL000000042" cannot become
 * two different barcodes that a case-sensitive unique index treats as distinct
 * (and neither of which a scanner would resolve reliably).
 *
 * This performs NO validity judgement — pair it with `parseBarcodeInput`, which
 * raises a client-safe error for everything this leaves unusable.
 */
export function normalizeBarcodeInput(value: string): string {
  return value.trim().toUpperCase();
}

export type BarcodeInputResult = { ok: true; value: string } | { ok: false; message: string };

/**
 * Validate a caller-supplied barcode. Returns a discriminated result rather
 * than throwing so routes can map it to a 400 with a precise, client-safe
 * message, exactly like the Zod issue lists the rest of the API returns.
 *
 * `value` must already have been through `normalizeBarcodeInput`.
 *
 * Rejections, in order:
 *   - empty / whitespace-only
 *   - inner whitespace
 *   - control characters
 *   - non A-Z0-9 characters
 *   - longer than BARCODE_MAX_LENGTH
 *   - the server-owned `OPL` + 9 digits namespace
 *
 * The last one is the important invariant. The generated namespace is owned by
 * the sequence. If manual assignment were allowed to claim an `OPL000000123`
 * value, the sequence would eventually hand out that same value and the
 * allocation would collide with a manual row. Reserving the namespace makes
 * that collision impossible by construction rather than by a racy existence
 * check, and it means no user can ever pass off a fabricated code as a
 * system-issued one.
 */
export function parseBarcodeInput(value: string): BarcodeInputResult {
  if (value.length === 0) return { ok: false, message: "Barcode must not be empty" };
  if (/\s/.test(value)) return { ok: false, message: "Barcode must not contain whitespace" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, message: "Barcode must not contain control characters" };
  if (value.length > BARCODE_MAX_LENGTH) {
    return { ok: false, message: `Barcode must be at most ${BARCODE_MAX_LENGTH} characters` };
  }
  if (!BARCODE_ALLOWED_PATTERN.test(value)) {
    return { ok: false, message: "Barcode may only contain uppercase letters A-Z and digits 0-9" };
  }
  if (isGeneratedBarcode(value)) {
    return { ok: false, message: `Barcodes in the ${BARCODE_PREFIX} namespace are issued by the system and cannot be assigned manually` };
  }
  return { ok: true, value };
}

/**
 * Decide what a product write should persist for `barcode`, validating a
 * caller-supplied value in the process.
 *
 * `supplied` is the raw request value:
 *   - `undefined` / absent  -> the caller asked for no specific value, so the
 *     server allocates one from the sequence (`generate`).
 *   - `null` / empty string -> the caller explicitly wants "no barcode". On an
 *     update this means "leave the stored value alone" (`keep`); a barcode is
 *     never silently blanked by an ordinary edit.
 *   - anything else         -> validate and assign (`assign`), or report a
 *     client-safe reason to reject it (`invalid`).
 *
 * This never inspects the product record: the decision is purely a function of
 * the caller-supplied value, so a barcode can never be derived from mutable
 * product attributes.
 */
export type BarcodeWriteDecision =
  | { action: "generate" }
  | { action: "keep" }
  | { action: "assign"; value: string }
  | { action: "invalid"; message: string };

export function resolveBarcodeForWrite(supplied: unknown): BarcodeWriteDecision {
  if (supplied === undefined) return { action: "generate" };
  if (supplied === null) return { action: "keep" };
  if (typeof supplied !== "string") return { action: "invalid", message: "Barcode must be a string" };
  const normalized = normalizeBarcodeInput(supplied);
  if (normalized.length === 0) return { action: "keep" };
  const parsed = parseBarcodeInput(normalized);
  return parsed.ok ? { action: "assign", value: parsed.value } : { action: "invalid", message: parsed.message };
}
