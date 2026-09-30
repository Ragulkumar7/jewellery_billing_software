import { Router, type Router as RouterType } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { processSalesReturn } from "../services/sales-returns.js";
import { authenticate, requireScope, scopeFilter, type AuthenticatedRequest } from "../middleware/authorization.js";
import { conflict, notFound } from "../middleware/http-error.js";
import { round2 } from "../services/finance.js";
import { PRINT_SETTING_KEYS, readPrintSettings } from "../services/document-print.js";
import { printItemImageSelect } from "../services/document-print-query.js";
import { renderSalesReturnDocument } from "../services/sales-return-print.js";

// Client prices/totals/returnType are deliberately excluded from the schema
// (never trusted); zod strips them, keeping the legacy frontend payload valid.
const returnItemSchema = z.object({
  invoiceItemId: z.string().uuid(),
  quantity: z.number().int().positive(),
});

const createReturnSchema = z.object({
  invoiceId: z.string().uuid(),
  refundType: z.enum(["Refund", "Exchange", "Credit Note"]).default("Refund"),
  customerId: z.string().uuid().nullable().optional(),
  customerName: z.string().nullable().optional(),
  reason: z.string().max(1000).nullable().optional(),
  idempotencyKey: z.string().uuid().nullable().optional(),
  items: z.array(returnItemSchema).min(1),
});

const heldBillSchema = z.object({
  customerId: z.string().uuid().nullable().optional(),
  customerName: z.string().nullable().optional(),
  cart: z.array(z.record(z.string(), z.unknown())),
  subtotal: z.number().nonnegative(),
  discount: z.number().nonnegative().default(0),
  grandTotal: z.number().nonnegative(),
  paymentMethod: z.string().nullable().optional(),
  amountPaid: z.number().nonnegative().default(0),
  staffName: z.string().nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

function hasPerm(req: AuthenticatedRequest, key: string): boolean {
  return req.auth?.permissions.has("*") || req.auth?.permissions.has(key) || false;
}

export const returnsRouter: RouterType = Router();

// ---------- Sales Returns ----------

returnsRouter.get("/api/sales/returns", authenticate, requireScope("sales.return.view", "r.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const q = req.query.q ? String(req.query.q).trim() : null;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
    const conditions: string[] = [];
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "sales.return.view", "r.created_by", params);
    if (ownerFilter) conditions.push(ownerFilter);
    if (q) {
      params.push(`%${q}%`);
      conditions.push(`(r.return_number ilike $${params.length} or coalesce(r.customer_name, '') ilike $${params.length})`);
    }
    const where = conditions.length ? ` where ${conditions.join(" and ")}` : "";
    params.push(limit);
    const { rows } = await pool.query(
      `select r.*, r.subtotal::float8 as subtotal, r.gst_amount::float8 as gst_amount, r.grand_total::float8 as grand_total,
        i.invoice_number,
        (select count(*) from return_items it where it.return_id = r.id)::int as item_count
       from sales_returns r left join invoices i on i.id = r.invoice_id${where}
       order by r.created_at desc limit $${params.length}`,
      params,
    );
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

returnsRouter.get("/api/sales/returns/eligible-invoices", authenticate, requireScope("sales.return.create", "i.salesperson_id"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "sales.return.create", "i.salesperson_id", params);
    const { rows } = await pool.query(
      `select i.*, i.subtotal::float8 as subtotal, i.gst_amount::float8 as gst_amount, i.round_off::float8 as round_off,
        i.grand_total::float8 as grand_total, i.amount_paid::float8 as amount_paid, i.outstanding_balance::float8 as outstanding_balance,
        i.silver_rate::float8 as silver_rate
       from invoices i
       where ${ownerFilter ? `${ownerFilter} and ` : ""}i.status in ('Paid', 'Partially Paid', 'Unpaid')
       order by i.invoice_date desc, i.created_at desc limit 50`,
      params,
    );
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

returnsRouter.get("/api/sales/returns/:id", authenticate, requireScope("sales.return.view", "r.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.return.view", "r.created_by", params);
    const { rows } = await pool.query(
      `select r.*, r.subtotal::float8 as subtotal, r.gst_amount::float8 as gst_amount, r.grand_total::float8 as grand_total,
        i.invoice_number
       from sales_returns r left join invoices i on i.id = r.invoice_id where r.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`,
      params,
    );
    const ret = rows[0];
    if (!ret) return res.status(404).json({ success: false, message: "Sales return not found" });
    const itemsResult = await pool.query(
      `select it.*, it.quantity::float8 as quantity, it.unit_price::float8 as unit_price, it.line_total::float8 as line_total
       from return_items it where it.return_id = $1 order by it.created_at`,
      [req.params.id],
    );
    res.json({ success: true, data: { salesReturn: ret, items: itemsResult.rows } });
  } catch (error) { next(error); }
});

returnsRouter.get("/api/sales/returns/:id/print", authenticate, requireScope("sales.return.view", "r.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.return.view", "r.created_by", params);
    const returnResult = await pool.query(
      `select r.return_number, to_char(r.return_date, 'YYYY-MM-DD') as return_date, r.status, r.return_type, r.refund_type,
              r.reason, r.processed_by,
              r.subtotal::float8 as subtotal, r.gst_amount::float8 as gst_amount, r.grand_total::float8 as grand_total,
              r.customer_name, c.mobile as customer_mobile, i.invoice_number
       from sales_returns r
       left join customers c on c.id = r.customer_id
       left join invoices i on i.id = r.invoice_id
       where r.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`, params,
    );
    const ret = returnResult.rows[0];
    if (!ret) return res.status(404).json({ success: false, message: "Sales return not found" });

    // return_items stores only quantities and money, so the description has to
    // come from the original invoice line each return item points at.
    const itemsResult = await pool.query(
      `select it.quantity::float8 as quantity, it.unit_price::float8 as unit_price, it.line_total::float8 as line_total,
              ii.sku, ii.name,
              ${printItemImageSelect}
       from return_items it left join invoice_items ii on ii.id = it.invoice_item_id
       where it.return_id = $1 order by it.created_at`, [req.params.id],
    );

    const settingsResult = await pool.query(
      "select setting_key, setting_value from settings where setting_key = any($1)", [PRINT_SETTING_KEYS],
    );

    const html = renderSalesReturnDocument(
      ret,
      itemsResult.rows,
      readPrintSettings(settingsResult.rows),
    );
    res.type("html").send(html);
  } catch (error) { next(error); }
});

returnsRouter.get("/api/sales/invoices/:id/items", authenticate, requireScope("sales.return.create", "i.salesperson_id"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.return.create", "i.salesperson_id", params);
    const { rows } = await pool.query(
      `select it.*, it.gross_weight::float8 as gross_weight, it.net_weight::float8 as net_weight, it.stone_weight::float8 as stone_weight,
        it.silver_rate::float8 as silver_rate, it.making_charge::float8 as making_charge, it.stone_charge::float8 as stone_charge,
        it.other_charge::float8 as other_charge, it.gst_rate::float8 as gst_rate, it.unit_price::float8 as unit_price,
        it.line_total::float8 as line_total,
        (select coalesce(sum(ri.quantity),0)::float8
           from return_items ri join sales_returns sr on sr.id = ri.return_id
          where ri.invoice_item_id = it.id and sr.status = 'Processed') as already_returned
       from invoice_items it join invoices i on i.id = it.invoice_id
       where it.invoice_id = $1${ownerFilter ? ` and ${ownerFilter}` : ""} order by it.created_at`,
      params,
    );
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

async function findReturnByIdempotencyKey(db: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }, key: string) {
  const { rows } = await db.query(
    `select r.*, r.subtotal::float8 as subtotal, r.gst_amount::float8 as gst_amount, r.grand_total::float8 as grand_total,
      i.invoice_number
     from sales_returns r left join invoices i on i.id = r.invoice_id where r.idempotency_key = $1`,
    [key],
  );
  return rows[0] ?? null;
}

returnsRouter.post("/api/sales/returns", authenticate, requireScope("sales.return.create", "salesperson_id"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const parsed = createReturnSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid return payload", issues: parsed.error.issues });
  if (!hasPerm(req, "sales.return.process")) return res.status(403).json({ success: false, message: "Missing permission: sales.return.process" });
  const input = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("begin");

    // Replay: returning the same idempotencyKey always yields the same sales
    // return row instead of processing a duplicate.
    if (input.idempotencyKey) {
      const existing = await findReturnByIdempotencyKey(client, input.idempotencyKey);
      if (existing) {
        await client.query("commit");
        return res.json({ success: true, data: existing, idempotentReplay: true });
      }
    }

    const invoiceParams: unknown[] = [input.invoiceId];
    const invoiceOwnerFilter = scopeFilter(req, "sales.return.create", "salesperson_id", invoiceParams);
    const invoiceResult = await client.query(`select * from invoices where id = $1${invoiceOwnerFilter ? ` and ${invoiceOwnerFilter}` : ""} for update`, invoiceParams);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");

    const invItemsResult = await client.query("select * from invoice_items where invoice_id = $1", [input.invoiceId]);
    const result = await processSalesReturn(client, {
      invoice,
      invItems: invItemsResult.rows,
      requestItems: input.items,
      refundType: input.refundType,
      customerId: input.customerId ?? null,
      customerName: input.customerName ?? null,
      reason: input.reason ?? null,
      idempotencyKey: input.idempotencyKey ?? null,
      userId: req.auth?.userId ? String(req.auth.userId) : null,
    });

    await client.query("commit");
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    // 23505 = unique_violation. A concurrent request with the same key won the
    // race and committed first — return its row instead of failing.
    if (input.idempotencyKey && (error as { code?: string }).code === "23505") {
      const existing = await findReturnByIdempotencyKey(pool, input.idempotencyKey).catch(() => null);
      if (existing) return res.json({ success: true, data: existing, idempotentReplay: true });
    }
    next(error);
  } finally {
    client.release();
  }
});

// ---------- Held Bills ----------

returnsRouter.get("/api/sales/held-bills", authenticate, requireScope("sales.heldbill.view", "hb.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const onlyHeld = req.query.status ? String(req.query.status) : "Held";
    const limit = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "sales.heldbill.view", "hb.created_by", params);
    params.push(onlyHeld);
    params.push(limit);
    const { rows } = await pool.query(
      `select hb.*, hb.subtotal::float8 as subtotal, hb.discount::float8 as discount, hb.grand_total::float8 as grand_total,
        hb.amount_paid::float8 as amount_paid
       from held_bills hb where ${ownerFilter ? `${ownerFilter} and ` : ""}hb.status = $${params.length - 1} order by hb.created_at desc limit $${params.length}`,
      params,
    );
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

returnsRouter.post("/api/sales/held-bills", authenticate, requireScope("sales.heldbill.create"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const parsed = heldBillSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid held bill payload", issues: parsed.error.issues });
  const input = parsed.data;
  try {
    const { rows } = await pool.query(
      `insert into held_bills (customer_id, customer_name, cart, subtotal, discount, grand_total, payment_method, amount_paid, staff_name, notes, status, expires_at, created_by)
       values ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,'Held',now() + interval '7 days',$11) returning *`,
      [input.customerId ?? null, input.customerName, JSON.stringify(input.cart), round2(input.subtotal), round2(input.discount), round2(input.grandTotal), input.paymentMethod ?? null, round2(input.amountPaid), input.staffName ?? null, input.notes ?? null, req.auth?.userId ?? null],
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (error) { next(error); }
});

returnsRouter.post("/api/sales/held-bills/:id/resume", authenticate, requireScope("sales.heldbill.resume", "created_by"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const billParams: unknown[] = [req.params.id];
    const billOwnerFilter = scopeFilter(req, "sales.heldbill.resume", "created_by", billParams);
    const result = await client.query(`select * from held_bills where id = $1${billOwnerFilter ? ` and ${billOwnerFilter}` : ""} for update`, billParams);
    const bill = result.rows[0];
    if (!bill) throw notFound("Held bill not found");
    if (bill.status !== "Held") throw conflict(`Held bill is already ${bill.status}`);
    await client.query(
      "update held_bills set status = 'Resumed', resumed_at = now(), resumed_by = $2 where id = $1",
      [req.params.id, req.auth?.userId ?? null],
    );
    await client.query("commit");
    res.json({ success: true, data: bill });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});
