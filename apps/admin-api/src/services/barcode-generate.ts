// ---------------------------------------------------------------------------
// Database-backed barcode allocation.
//
// Concurrency safety is the whole point of this module. A barcode is allocated
// from a PostgreSQL sequence (`product_barcode_seq`, migration 028) with
// nextval, which is atomic and database-backed. Explicitly NOT used:
//
//   * `select max(barcode) + 1` — two concurrent creates read the same maximum
//     and allocate the same value.
//   * an in-process counter — two API instances (or a restart) duplicate it,
//     and it is lost the moment the process dies.
//
// Uniqueness does not depend on the sequence alone: `products_barcode_key`
// (UNIQUE, from migration 001) is the final backstop, and the generated
// `OPL`+9 namespace is reserved server-side (barcode.ts) so a manually assigned
// value can never sit where the sequence is about to land.
//
// nextval is intentionally non-transactional. A rolled-back insert burns its
// number rather than releasing it, so a barcode value is never handed out
// twice — a gap in the sequence is the correct trade for "never silently
// reused". Callers run generation inside the same transaction as the insert
// when they need the value bound to a row.
// ---------------------------------------------------------------------------

import { BARCODE_PREFIX, BARCODE_SEQ_WIDTH, BARCODE_SEQUENCE } from "./barcode.js";

/** Minimal SQL surface — lets the tests run against a real pool or a double. */
export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
};

/**
 * SQL expression producing one generated barcode. The prefix and the zero-pad
 * width are interpolated from the single source of truth in barcode.ts, so the
 * database-generated value and `formatBarcode()` can never disagree.
 *
 * The value is built in SQL rather than in JS so the number never has to
 * round-trip through application memory: `lpad` zero-pads exactly as the format
 * requires and the bigint cast avoids any float-precision concern.
 */
const NEXT_BARCODE_SQL = `'${BARCODE_PREFIX}' || lpad(nextval('${BARCODE_SEQUENCE}')::text, ${BARCODE_SEQ_WIDTH}, '0')`;

/**
 * Allocate one generated barcode.
 *
 * Must be called on the same connection — and therefore inside the same
 * transaction — as the insert that consumes it, so the allocated value and the
 * row that carries it commit or roll back together.
 */
export async function nextBarcode(db: Queryable): Promise<string> {
  const { rows } = await db.query(`select ${NEXT_BARCODE_SQL} as barcode`);
  const barcode = rows[0]?.barcode;
  if (typeof barcode !== "string" || barcode.length === 0) {
    throw new Error(`Failed to allocate a barcode from ${BARCODE_SEQUENCE}`);
  }
  return barcode;
}

export type BulkBarcodeResult = {
  /** Rows that received a barcode during this run. */
  assigned: number;
  /** Rows that already had a barcode and were left untouched. */
  skipped: number;
  /** Rows this run could not allocate, with the reason. */
  errors: { sku: string; message: string }[];
  /** Whether another pass is needed (true when any row errored). */
  moreWork: boolean;
};

export type BulkBarcodeOptions = {
  /** Rows claimed per pass. Keeps the lock footprint and memory bounded. */
  batchSize?: number;
  /** Hard cap on rows processed in one run; 0 = unbounded (still batched). */
  limit?: number;
  /** Acting user id recorded on the audit entry. */
  userId?: string | null;
};

export const DEFAULT_BULK_BATCH_SIZE = 250;

/**
 * Fill in missing barcodes across the catalog, in bounded batches.
 *
 * Properties the 1000+ SKU catalog requires:
 *   * idempotent — the claim query filters `barcode is null`, so re-running
 *     assigns nothing and leaves every existing barcode byte-for-byte intact.
 *     A rerun is the documented recovery path.
 *   * resumable — each row commits independently, so an interrupted run simply
 *     resumes from whatever is still NULL.
 *   * bounded — a page of ids at a time and a hard `limit`; the whole catalog is
 *     never loaded into application memory and no unbounded batch is issued.
 *   * deterministic — allocation comes from the sequence, so uniqueness holds
 *     regardless of the order rows happen to be processed in.
 *
 * Concurrent runs are safe: rows are claimed with `for update skip locked`, so
 * a second operator partitions the remaining work instead of allocating for a
 * row another run already holds.
 */
export async function generateMissingBarcodes(
  db: Queryable,
  options: BulkBarcodeOptions = {},
): Promise<BulkBarcodeResult> {
  const batchSize = Math.max(1, Math.min(options.batchSize ?? DEFAULT_BULK_BATCH_SIZE, 1000));
  const limit = Math.max(0, options.limit ?? 0);
  const result: BulkBarcodeResult = { assigned: 0, skipped: 0, errors: [], moreWork: false };

  let processed = 0;
  let claimedAny = false;
  for (;;) {
    const remaining = limit === 0 ? batchSize : Math.min(batchSize, limit - processed);
    if (remaining <= 0) break;

    const batch = await claimBatch(db, remaining);
    if (batch.length === 0) break;
    claimedAny = true;

    for (const row of batch) {
      try {
        if (await allocateForSku(db, row.id, options.userId ?? null)) result.assigned += 1;
        else result.skipped += 1;
      } catch (error) {
        result.errors.push({ sku: row.sku, message: error instanceof Error ? error.message : String(error) });
        result.moreWork = true;
      }
    }
    processed += batch.length;
  }

  // A run that found nothing to do still reports how many barcodes already
  // exist, so an operator can tell "already complete" from "no products".
  if (!claimedAny) {
    const { rows } = await db.query("select count(*)::int as n from products where barcode is not null");
    result.skipped = Number(rows[0]?.n ?? 0);
  }
  return result;
}

type ClaimedRow = { id: string; sku: string };

/**
 * Claim up to `size` NULL-barcode rows for this run.
 *
 * `for update skip locked` is what makes concurrent runs safe: a second run's
 * claim skips rows this run already holds, so the two partition the work. The
 * lock ends with the statement's implicit transaction, which is safe because the
 * UPDATE below re-asserts `barcode is null` as the real guard — a barcode that
 * appeared in between is never overwritten.
 */
async function claimBatch(db: Queryable, size: number): Promise<ClaimedRow[]> {
  const { rows } = await db.query(
    `select id, sku from products
      where barcode is null
      order by created_at, id
      limit $1
      for update skip locked`,
    [size],
  );
  return rows as ClaimedRow[];
}

/**
 * Allocate and persist one barcode for a single product, then audit it.
 *
 * Runs on the caller's connection so a caller needing the barcode and the audit
 * row to commit together can wrap this in a transaction.
 */
async function allocateForSku(db: Queryable, productId: string, userId: string | null): Promise<boolean> {
  const { rows } = await db.query(
    `update products set barcode = ${NEXT_BARCODE_SQL}
      where id = $1 and barcode is null
      returning id, sku, barcode`,
    [productId],
  );
  if (!rows[0]) return false;
  await db.query(
    `insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks)
     values ($1, 'Inventory', 'Generated Barcode', 'Products', $2, $3, $4)`,
    [
      userId,
      rows[0].id,
      JSON.stringify({ barcode: rows[0].barcode }),
      `Barcode ${rows[0].barcode} generated for SKU ${rows[0].sku}`,
    ],
  );
  return true;
}
