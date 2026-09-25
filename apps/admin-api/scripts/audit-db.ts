import { Pool } from "pg";
import { env } from "../src/config/index.js";

// ---------------------------------------------------------------------------
// Real-PG integration harness for the transaction-integrity invariants hardened
// during Batch 3. Read-only: no writes, no DDL. Intended for a dev/staging
// database — it refuses to run pointed at a production NODE_ENV.
//
// Baseline: known historical / seeded-fixture anomalies are enumerated below
// so the harness is green today and turns red only for NEW regressions.
// ---------------------------------------------------------------------------

interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

if (env.NODE_ENV === "production") {
  console.error("audit-db refuses to run when NODE_ENV=production (harness is for dev/staging databases)");
  process.exit(2);
}
if (!env.DATABASE_URL) {
  console.error("audit-db requires DATABASE_URL");
  process.exit(2);
}

const pool = new Pool({ connectionString: env.DATABASE_URL, max: 4, connectionTimeoutMillis: 5_000 });
const results: CheckResult[] = [];
const eps = 0.01;

// Sales invoice total identity. computeTotals allocates discount per line, so
// the STORED subtotal is already post-discount — the invariant is
// subtotal + gst_amount + round_off = grand_total (the discount is NOT
// subtracted again).
const INVOICE_IDENTITY_BASELINE = new Set([
  // Draft invoice with round_off=0 while the engine would need round_off=0.5 to
  // make grand_total a whole rupee (identity gap −0.5). Never finalized, no
  // financial effect — historical draft data.
  "SI-2026-1017",
]);

// Purchase invoice total identity. computePurchaseTotals keeps subtotal as the
// PRE-discount sum and subtracts discount once:
// subtotal − discount + gst_amount + round_off = grand_total.
// The TEST-PI fixtures (seeded 2026-08-15, direct SQL, never through the API
// engine) store grand_total = subtotal + gst_amount and record the discount
// without subtracting it — a seed-data artifact, report-only.
const PURCHASE_IDENTITY_BASELINE = new Set([
  "TEST-PI-20260801", "TEST-PI-20260802", "TEST-PI-20260803", "TEST-PI-20260804", "TEST-PI-20260805",
]);

// Payments that were recorded before the Batch-2 F14 ledger fix with no
// matching ledger_entries row; SI-2026-1013 and SI-2026-1014 have partial
// ledger coverage (one each). SR-2026-1002/1004/1005/1007 are Outgoing refund
// payments whose referenced sales returns and invoices (SI-2026-1025/1033/1035/
// 1043) do not exist — seeded UAT fixture data created 2026-09-09 (the current
// sales-returns path posts the 'Sales Return Refund' ledger atomically). All
// historical — report-only, never backfilled.
const PAYMENT_LEDGER_BASELINE = new Set([
  "SI-2026-1001", "SI-2026-1003", "SI-2026-1004", "SI-2026-1005", "SI-2026-1006",
  "SI-2026-1007", "SI-2026-1012", "SI-2026-1088", "SI-2026-1090", "SI-2026-1091",
  "SR-2026-1002", "SR-2026-1004", "SR-2026-1005", "SR-2026-1007",
]);

// Invoices where invoice.status did not transition alongside payment_status.
// Pre-fix artifact (razorpay settle and the manual payment route now set both
// columns together). Historical — report-only.
const STATUS_MISMATCH_BASELINE = new Set(["SI-2026-1008", "SI-2026-1013", "SI-2026-1014", "SI-2026-1089"]);

async function invoiceIdentity(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select invoice_number, subtotal, discount, gst_amount, round_off, grand_total, status from invoices",
  );
  const violations: string[] = [];
  for (const r of rows) {
    if (r.status === "Cancelled") continue;
    const identity = Number(r.subtotal) + Number(r.gst_amount) + Number(r.round_off);
    if (Math.abs(identity - Number(r.grand_total)) > eps && !INVOICE_IDENTITY_BASELINE.has(r.invoice_number)) {
      violations.push(`${r.invoice_number}: identity ${identity.toFixed(2)} != grand ${Number(r.grand_total).toFixed(2)}`);
    }
  }
  return { name: "invoice-total-identity", pass: violations.length === 0, detail: violations.length ? violations.join(" | ") : `${rows.length} invoices consistent` };
}

async function purchaseIdentity(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select pi_number, subtotal, discount, gst_amount, round_off, grand_total, status from purchase_invoices",
  );
  const violations: string[] = [];
  for (const r of rows) {
    if (r.status === "Cancelled") continue;
    const identity = Number(r.subtotal) - Number(r.discount) + Number(r.gst_amount) + Number(r.round_off);
    if (Math.abs(identity - Number(r.grand_total)) > eps && !PURCHASE_IDENTITY_BASELINE.has(r.pi_number)) {
      violations.push(`${r.pi_number}: identity ${identity.toFixed(2)} != grand ${Number(r.grand_total).toFixed(2)}`);
    }
  }
  return { name: "purchase-total-identity", pass: violations.length === 0, detail: violations.length ? violations.join(" | ") : `${rows.length} purchase invoices consistent` };
}

async function paymentLedgerCompleteness(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select p.reference, count(p.id)::int as payments, count(l.id)::int as ledger_rows
    from payments p
    left join ledger_entries l on l.reference = p.reference
    where p.status = 'Completed'
    group by p.reference
    having count(p.id) > count(l.id)
  `);
  const violations = rows.filter((r) => !PAYMENT_LEDGER_BASELINE.has(r.reference));
  return {
    name: "payment-ledger-completeness",
    pass: violations.length === 0,
    detail: violations.length ? `payments without ledger rows: ${violations.map((v) => v.reference).join(", ")}` : (rows.length ? `${rows.length} historical baseline references skipped` : "every completed payment has a ledger row"),
  };
}

async function invoiceStatusSync(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select invoice_number, status, payment_status from invoices where status not in ('Draft', 'Cancelled') and status is distinct from payment_status",
  );
  const violations = rows.filter((r) => !STATUS_MISMATCH_BASELINE.has(r.invoice_number));
  return {
    name: "invoice-status-sync",
    pass: violations.length === 0,
    detail: violations.length ? `status != payment_status: ${violations.map((v) => `${v.invoice_number} (${v.status}/${v.payment_status})`).join(", ")}` : (rows.length ? `${rows.length} historical baseline rows skipped` : "all invoices keep status aligned with payment_status"),
  };
}

async function noOrphans(): Promise<CheckResult> {
  const checks: [string, string][] = [
    ["invoice_items without invoice", "select count(*)::int as n from invoice_items ii left join invoices i on i.id = ii.invoice_id where i.id is null"],
    ["invoice_items without product", "select count(*)::int as n from invoice_items ii left join products p on p.id = ii.product_id where p.id is null"],
    ["payments without expense", "select count(*)::int as n from payments p left join expenses e on e.id = p.party_id where p.payment_type = 'Expense Payment' and p.party_id is not null and e.id is null"],
    ["stock_movements without product", "select count(*)::int as n from stock_movements sm left join products p on p.id = sm.product_id where p.id is null"],
    ["return_items without sales_return", "select count(*)::int as n from return_items ri left join sales_returns sr on sr.id = ri.return_id where sr.id is null"],
    ["return_items without invoice_item", "select count(*)::int as n from return_items ri left join invoice_items ii on ii.id = ri.invoice_item_id where ii.id is null"],
    ["pi_items without purchase_invoice", "select count(*)::int as n from pi_items it left join purchase_invoices pi on pi.id = it.pi_id where pi.id is null"],
    ["pr_items without purchase_return", "select count(*)::int as n from pr_items it left join purchase_returns pr on pr.id = it.return_id where pr.id is null"],
    ["grn_items without grn", "select count(*)::int as n from grn_items gi left join grns g on g.id = gi.grn_id where g.id is null"],
    ["po_items without purchase_order", "select count(*)::int as n from po_items it left join purchase_orders po on po.id = it.po_id where po.id is null"],
  ];
  const found: string[] = [];
  for (const [label, sql] of checks) {
    const { rows } = await pool.query(sql);
    if (rows[0].n > 0) found.push(`${label}: ${rows[0].n}`);
  }
  return { name: "fk-orphans", pass: found.length === 0, detail: found.length ? found.join(" | ") : `${checks.length} relationship checks clean` };
}

async function noNegativeStock(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select product_id, min(resulting_qty)::float8 as min_qty
    from stock_movements
    group by product_id
    having min(resulting_qty) < 0
  `);
  return { name: "stock-nonnegative", pass: rows.length === 0, detail: rows.length ? `negative resulting_qty on ${rows.length} product(s)` : "no negative resulting_qty in stock_movements" };
}

async function main() {
  try {
    results.push(await invoiceIdentity());
    results.push(await purchaseIdentity());
    results.push(await paymentLedgerCompleteness());
    results.push(await invoiceStatusSync());
    results.push(await noOrphans());
    results.push(await noNegativeStock());
  } finally {
    await pool.end();
  }

  let failures = 0;
  for (const r of results) {
    const icon = r.pass ? "PASS" : "FAIL";
    if (!r.pass) failures++;
    console.log(`[${icon}] ${r.name} — ${r.detail}`);
  }
  console.log(`\naudit-db: ${results.length - failures}/${results.length} checks passed`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("audit-db crashed:", error);
  process.exit(1);
});