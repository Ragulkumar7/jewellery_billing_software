// Backfill barcodes for every product that does not have one yet.
//
// Safe to run repeatedly and safe to interrupt: the run only ever touches rows
// where `barcode is null`, commits per row, and allocates from the database
// sequence. Re-running it therefore assigns nothing and leaves every existing
// barcode untouched, which makes it both the migration path and the recovery
// path for an interrupted run.
//
//   pnpm --filter admin-api generate-barcodes
//   pnpm --filter admin-api generate-barcodes -- --batch-size 500
//   pnpm --filter admin-api generate-barcodes -- --limit 100 --dry-run
//
// --dry-run reports how many products still need a barcode without allocating
// any, so it is safe to use on production as a read-only check.

import { pool } from "../src/db/pool.js";
import { DEFAULT_BULK_BATCH_SIZE, generateMissingBarcodes } from "../src/services/barcode-generate.js";

function readNumberFlag(name: string): number | null {
  const prefix = `--${name}=`;
  const inline = process.argv.find((argument) => argument.startsWith(prefix));
  if (inline) {
    const value = Number(inline.slice(prefix.length));
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  const index = process.argv.indexOf(`--${name}`);
  if (index > -1) {
    const value = Number(process.argv[index + 1]);
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  return null;
}

if (!pool) {
  console.error("DATABASE_URL is not configured. Set it in apps/admin-api/.env before running this script.");
  process.exit(1);
}

const dryRun = process.argv.includes("--dry-run");
const batchSize = readNumberFlag("batch-size") ?? DEFAULT_BULK_BATCH_SIZE;
const limit = readNumberFlag("limit") ?? 0;

try {
  const { rows } = await pool.query("select count(*)::int as pending from products where barcode is null");
  const pending = rows[0].pending as number;
  const alreadyAllocated = await pool.query("select count(*)::int as allocated from products where barcode is not null");

  console.log(`Products without a barcode: ${pending}`);
  console.log(`Products with a barcode:    ${alreadyAllocated.rows[0].allocated}`);

  if (dryRun) {
    console.log("\nDry run: nothing was changed and no barcode numbers were allocated.");
    await pool.end();
    process.exit(0);
  }

  if (pending === 0) {
    console.log("\nEvery product already has a barcode. Nothing to do.");
    await pool.end();
    process.exit(0);
  }

  console.log(`\nGenerating barcodes in batches of ${batchSize}${limit ? ` (limited to ${limit} products)` : ""}...`);
  const result = await generateMissingBarcodes(pool, { batchSize, limit });

  console.log(`\nAssigned: ${result.assigned}`);
  console.log(`Skipped:  ${result.skipped} (already had a barcode, left untouched)`);
  console.log(`Errors:   ${result.errors.length}`);
  for (const error of result.errors.slice(0, 20)) {
    console.error(`  ${error.sku}: ${error.message}`);
  }
  if (result.errors.length > 20) console.error(`  ...and ${result.errors.length - 20} more`);

  const { rows: remaining } = await pool.query("select count(*)::int as pending from products where barcode is null");
  const stillPending = remaining[0].pending as number;
  console.log(`\nProducts still without a barcode: ${stillPending}`);

  if (result.moreWork || stillPending > 0) {
    console.log("Re-run this command to continue; completed work is never repeated.");
  }

  await pool.end();
  process.exit(result.errors.length > 0 ? 1 : 0);
} catch (error) {
  console.error("Barcode generation failed:", error instanceof Error ? error.message : error);
  await pool.end();
  process.exit(1);
}
