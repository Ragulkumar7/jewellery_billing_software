import { Pool } from "pg";
import { env } from "../src/config/index.js";

// ---------------------------------------------------------------------------
// Real-PG integration harness for the transaction-integrity invariants hardened
// during Batch 3, extended during Batch 9 with data-drift checks (customer /
// supplier outstanding aggregates, payment-reconciliation conventions,
// movement-type whitelist, sold_qty identity, stock chain consistency,
// razorpay staleness, sync-log supersession, schema-migration sanity).
// Read-only: no writes, no DDL. Intended for a dev/staging database — it
// refuses to run pointed at a production NODE_ENV.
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

// Batch 9 baselines — all seeded-fixture / historical artifacts enumerated in
// the Batch 9 deep audit, report-only. The harness stays green today and turns
// red only for NEW anomalies.

// Customers whose outstanding_balance differs from the sum of their invoiced
// outstanding. Seeded UAT fixtures (direct SQL) whose stored balance equals a
// single invoice's outstanding rather than the aggregate.
const CUSTOMER_OUTSTANDING_BASELINE = new Set(["UAT Customer 10A", "Webhook Test"]);

// Supplier whose outstanding_balance differs from the sum of PI outstanding.
// Test Supplier Gold seeded with PIs never driven through the approve flow, so
// the stored 0 never tracked TEST-PI-04's outstanding.
const SUPPLIER_OUTSTANDING_BASELINE = new Set(["Test Supplier Gold"]);

// Products whose sold_qty differs from the movement stream (sale − return−
// cancellation). Direct-SQL seed backfills whose sold_qty was hand-set without
// a matching movement history.
const SOLD_QTY_BASELINE = new Set(["100", "101", "103", "104", "999", "TEST-001", "UAT-RING-10A"]);

// Products whose stock_movements resulting_qty chain breaks (a movement's
// resulting_qty ≠ previous resulting_qty + quantity_change). Same direct-SQL
// seed backfill artifact.
const STOCK_CHAIN_BASELINE = new Set(["0007", "100", "101", "103", "104", "999", "TEST-001", "UAT-RING-10A"]);

// sync_logs Failed rows never superseded by a later Synced row for the same
// (sync_type, entity_name). Both are Batch 3/4 media-test fixtures pushed
// against a Shopify dev store that no longer resolves the uploaded file id.
const SYNC_FAILURE_BASELINE = new Set(["nantha", "S2 Direct Verify"]);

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

async function customerOutstandingAggregate(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select c.name, c.outstanding_balance::float8 as stored,
           coalesce(sum(i.outstanding_balance)::float8, 0) as invoiced
    from customers c
    left join invoices i on i.customer_id = c.id and i.status not in ('Draft', 'Cancelled', 'Returned')
    group by c.id, c.name, c.outstanding_balance
    having abs(c.outstanding_balance - coalesce(sum(i.outstanding_balance)::float8, 0)) > ${eps}
  `);
  const violations = rows.filter((r) => !CUSTOMER_OUTSTANDING_BASELINE.has(r.name));
  return {
    name: "customer-outstanding-aggregate",
    pass: violations.length === 0,
    detail: violations.length ? `stored != invoices: ${violations.map((v) => `${v.name} (${v.stored}/${v.invoiced})`).join(", ")}` : (rows.length ? `${rows.length} seeded baseline customer(s) skipped` : "every customer outstanding_balance equals their invoiced outstanding"),
  };
}

async function supplierOutstandingAggregate(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select s.name, s.outstanding_balance::float8 as stored,
           coalesce(sum(pi.outstanding_balance)::float8, 0) as invoiced
    from suppliers s
    left join purchase_invoices pi on pi.supplier_id = s.id and pi.status not in ('Cancelled')
    group by s.id, s.name, s.outstanding_balance
    having abs(s.outstanding_balance - coalesce(sum(pi.outstanding_balance)::float8, 0)) > ${eps}
  `);
  const violations = rows.filter((r) => !SUPPLIER_OUTSTANDING_BASELINE.has(r.name));
  return {
    name: "supplier-outstanding-aggregate",
    pass: violations.length === 0,
    detail: violations.length ? `stored != PIs: ${violations.map((v) => `${v.name} (${v.stored}/${v.invoiced})`).join(", ")}` : (rows.length ? `${rows.length} seeded baseline supplier(s) skipped` : "every supplier outstanding_balance equals their PI outstanding"),
  };
}

async function invoicePaymentReconciliation(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select i.invoice_number, i.amount_paid::float8 as paid,
           coalesce(sum(case when p.direction in ('Incoming','In') and p.payment_type in ('Invoice Payment','Receipt','Advance Payment') then p.amount else 0 end)::float8, 0) as pay_total
    from invoices i
    left join payments p on p.reference = i.invoice_number and p.status = 'Completed'
    where i.status not in ('Draft', 'Cancelled')
    group by i.invoice_number, i.amount_paid
    having abs(i.amount_paid - coalesce(sum(case when p.direction in ('Incoming','In') and p.payment_type in ('Invoice Payment','Receipt','Advance Payment') then p.amount else 0 end)::float8, 0)) > ${eps}
  `);
  return {
    name: "invoice-payment-reconciliation",
    pass: rows.length === 0,
    detail: rows.length ? `amount_paid != payments: ${rows.map((v) => `${v.invoice_number} (${v.paid}/${v.pay_total})`).join(", ")}` : "every invoice amount_paid equals its incoming payments",
  };
}

async function purchasePaymentReconciliation(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select pi.pi_number, pi.amount_paid::float8 as paid,
           coalesce(sum(case when p.direction in ('Outgoing','Out') and p.payment_type in ('Supplier Payment','Payment') then p.amount else 0 end)::float8, 0) as pay_total
    from purchase_invoices pi
    left join payments p on p.reference = pi.pi_number and p.status = 'Completed'
    where pi.status not in ('Draft', 'Cancelled')
    group by pi.pi_number, pi.amount_paid
    having abs(pi.amount_paid - coalesce(sum(case when p.direction in ('Outgoing','Out') and p.payment_type in ('Supplier Payment','Payment') then p.amount else 0 end)::float8, 0)) > ${eps}
  `);
  return {
    name: "purchase-payment-reconciliation",
    pass: rows.length === 0,
    detail: rows.length ? `amount_paid != payments: ${rows.map((v) => `${v.pi_number} (${v.paid}/${v.pay_total})`).join(", ")}` : "every purchase invoice amount_paid equals its outgoing payments",
  };
}

const KNOWN_MOVEMENT_TYPES = new Set(["Sale", "Purchase Receipt", "Purchase Return", "Sales Return", "Cancellation"]);

async function movementTypeWhitelist(): Promise<CheckResult> {
  const { rows } = await pool.query("select distinct movement_type from stock_movements");
  const unknown = rows.map((r) => r.movement_type).filter((t) => !KNOWN_MOVEMENT_TYPES.has(t));
  return {
    name: "movement-type-whitelist",
    pass: unknown.length === 0,
    detail: unknown.length ? `unknown movement_type(s): ${unknown.join(", ")}` : `${rows.length} known movement_type value(s) in use`,
  };
}

async function soldQtyIdentity(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select p.sku, p.sold_qty::float8 as sold,
           coalesce(sum(case when sm.movement_type='Sale' then abs(sm.quantity_change) else 0 end),0)::float8 as sale_qty,
           coalesce(sum(case when sm.movement_type='Sales Return' then abs(sm.quantity_change) else 0 end),0)::float8 as return_qty,
           coalesce(sum(case when sm.movement_type='Cancellation' then abs(sm.quantity_change) else 0 end),0)::float8 as cancel_qty
    from products p
    left join stock_movements sm on sm.product_id = p.id
    group by p.sku, p.sold_qty
    having abs(p.sold_qty - (coalesce(sum(case when sm.movement_type='Sale' then abs(sm.quantity_change) else 0 end),0)
                           - coalesce(sum(case when sm.movement_type='Sales Return' then abs(sm.quantity_change) else 0 end),0)
                           - coalesce(sum(case when sm.movement_type='Cancellation' then abs(sm.quantity_change) else 0 end),0))) > ${eps}
  `);
  const violations = rows.filter((r) => !SOLD_QTY_BASELINE.has(r.sku));
  return {
    name: "sold-qty-identity",
    pass: violations.length === 0,
    detail: violations.length ? `sold != sale−return−cancel: ${violations.map((v) => `${v.sku} (${v.sold}/${v.sale_qty}/${v.return_qty}/${v.cancel_qty})`).join(", ")}` : (rows.length ? `${rows.length} seeded baseline SKU(s) skipped` : "every product sold_qty equals its sale−return−cancel movement stream"),
  };
}

async function stockChainConsistency(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    with ordered as (
      select product_id, quantity_change::float8 as qty, resulting_qty::float8 as resulting,
             lag(resulting_qty) over (partition by product_id order by created_at, id) as prev_resulting
      from stock_movements
    )
    select p.sku, o.qty, o.resulting, o.prev_resulting
    from ordered o join products p on p.id = o.product_id
    where o.prev_resulting is not null
      and abs(o.resulting - (o.prev_resulting + o.qty)) > ${eps}
  `);
  const violations = rows.filter((r) => !STOCK_CHAIN_BASELINE.has(r.sku));
  const flagged = violations.map((v) => `${v.sku} prev=${v.prev_resulting} qty=${v.qty} -> ${v.resulting}`);
  return {
    name: "stock-chain-consistency",
    pass: violations.length === 0,
    detail: flagged.length ? flagged.join(" | ") : (rows.length ? `${rows.length} seeded baseline movement(s) skipped` : "every resulting_qty equals previous resulting_qty + quantity_change"),
  };
}

async function razorpayNoStaleCreated(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select razorpay_order_id, status, created_at from razorpay_orders where status = 'Created'",
  );
  return {
    name: "razorpay-no-stale-created",
    pass: rows.length === 0,
    detail: rows.length ? `stale Created order(s): ${rows.map((v) => `${v.razorpay_order_id} (${v.created_at.toISOString()})`).join(", ")}` : "no razorpay order stuck in Created",
  };
}

async function syncLogUnsupersededFailures(): Promise<CheckResult> {
  const { rows } = await pool.query(`
    select f.sync_type, f.entity_name, f.created_at::date as failed_at
    from sync_logs f
    where f.status = 'Failed'
      and not exists (
        select 1 from sync_logs s
        where s.sync_type = f.sync_type and s.entity_name = f.entity_name
          and s.status = 'Synced' and s.created_at > f.created_at
      )
    order by f.entity_name
  `);
  const violations = rows.filter((r) => !SYNC_FAILURE_BASELINE.has(r.entity_name));
  return {
    name: "sync-log-unsuperseded-failures",
    pass: violations.length === 0,
    detail: violations.length ? `Failed w/o later Synced: ${violations.map((v) => `${v.sync_type}[${v.entity_name}]`).join(", ")}` : (rows.length ? `${rows.length} seeded baseline sync failure(s) skipped` : "every Failed sync_log is superseded by a later Synced row"),
  };
}

async function schemaMigrationSanity(): Promise<CheckResult> {
  const { rows } = await pool.query("select filename from schema_migrations order by filename");
  const names = rows.map((r) => r.filename);
  const dups = names.filter((n, i) => names.indexOf(n) !== i);
  const badPrefix = names.filter((n) => !/^\d{3}_/.test(n));
  const applied = new Set(names.map((n) => n.slice(0, 3)));
  const gaps: string[] = [];
  if (applied.size) {
    const maxP = Math.max(...[...applied].map((p) => Number(p)));
    for (let p = 1; p <= maxP; p++) {
      const pad = String(p).padStart(3, "0");
      if (!applied.has(pad)) gaps.push(pad);
    }
  }
  const problems = [...dups.map((n) => `duplicate ${n}`), ...badPrefix.map((n) => `bad prefix ${n}`), ...gaps.map((g) => `gap before ${g}`)];
  return {
    name: "schema-migration-sanity",
    pass: problems.length === 0,
    detail: problems.length ? problems.join(", ") : `${names.length} migrations applied contiguously (001..${String(Math.max(...[...applied].map((p) => Number(p)))).padStart(3, "0")})`,
  };
}

async function barcodeUniqueness(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select barcode, count(*)::int as n from products where barcode is not null group by barcode having count(*) > 1",
  );
  return {
    name: "barcode-uniqueness",
    pass: rows.length === 0,
    detail: rows.length
      ? rows.map((r) => `${r.barcode} x${r.n}`).join(", ")
      : "every non-null barcode is unique",
  };
}

async function barcodeFormat(): Promise<CheckResult> {
  const { rows } = await pool.query(
    "select sku, barcode from products where barcode is not null and not (barcode = btrim(barcode) and char_length(barcode) between 1 and 32 and barcode ~ '^[A-Z0-9]+$')",
  );
  return {
    name: "barcode-format",
    pass: rows.length === 0,
    detail: rows.length
      ? rows.map((r) => `${r.sku}=${JSON.stringify(r.barcode)}`).join(", ")
      : "every non-null barcode matches the format invariant",
  };
}

async function barcodeNoEmptyString(): Promise<CheckResult> {
  const { rows } = await pool.query("select count(*)::int as n from products where barcode is not null and btrim(barcode) = ''");
  return {
    name: "barcode-no-empty-string",
    pass: rows[0].n === 0,
    detail: rows[0].n === 0
      ? "no empty-string barcodes; an empty string is neither scannable nor a real 'not allocated yet'"
      : `${rows[0].n} empty-string barcode(s) remain`,
  };
}

async function barcodeGeneratedNamespace(): Promise<CheckResult> {
  // Two distinct failure modes for the server-issued OPL namespace:
  //   1. a value in the namespace that is not the exact issued shape, which
  //      means something wrote it directly rather than through the API; and
  //   2. the sequence sitting behind a value already in use, which would let a
  //      future allocation reissue a barcode that is already on a printed label.
  const { rows: malformed } = await pool.query(
    "select sku, barcode from products where barcode ~ '^OPL' and barcode !~ '^OPL[0-9]{9}$'",
  );
  const { rows: sequenceRow } = await pool.query("select last_value from product_barcode_seq");
  const { rows: highestRow } = await pool.query(
    "select coalesce(max(nullif(regexp_replace(barcode, '^OPL0*', ''), '')::bigint), 0) as n from products where barcode ~ '^OPL[0-9]{9}$'",
  );
  const lastValue = BigInt(sequenceRow[0].last_value as string);
  const maxUsed = BigInt(highestRow[0].n as string);
  const behind = lastValue < maxUsed;
  return {
    name: "barcode-generated-namespace",
    pass: malformed.length === 0 && !behind,
    detail: malformed.length
      ? `malformed OPL barcodes: ${malformed.map((r) => `${r.sku}=${r.barcode}`).join(", ")}`
      : behind
        ? `sequence last_value ${lastValue} is behind the highest allocated barcode ${maxUsed}; it could reissue a live barcode`
        : `OPL barcodes well-formed; sequence at ${lastValue} is at or ahead of the highest allocated (${maxUsed})`,
  };
}

async function main() {
  try {
    results.push(await invoiceIdentity());
    results.push(await purchaseIdentity());
    results.push(await paymentLedgerCompleteness());
    results.push(await invoiceStatusSync());
    results.push(await noOrphans());
    results.push(await noNegativeStock());
    results.push(await customerOutstandingAggregate());
    results.push(await supplierOutstandingAggregate());
    results.push(await invoicePaymentReconciliation());
    results.push(await purchasePaymentReconciliation());
    results.push(await movementTypeWhitelist());
    results.push(await soldQtyIdentity());
    results.push(await stockChainConsistency());
    results.push(await razorpayNoStaleCreated());
    results.push(await syncLogUnsupersededFailures());
    results.push(await schemaMigrationSanity());
    results.push(await barcodeUniqueness());
    results.push(await barcodeFormat());
    results.push(await barcodeNoEmptyString());
    results.push(await barcodeGeneratedNamespace());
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