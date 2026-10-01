import { Router, type Router as RouterType } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { authenticate, requireScope, scopeFilter, type AuthenticatedRequest } from "../middleware/authorization.js";
import { badRequest, conflict, notFound } from "../middleware/http-error.js";
import { renderInvoiceDocument } from "../services/invoice-print.js";
import { PRINT_SETTING_KEYS, readPrintSettings } from "../services/document-print.js";
import { printItemImageSelect } from "../services/document-print-query.js";
import { renderSalesOrderDocument } from "../services/sales-order-print.js";
import { calculateUnitPrice, getCurrentSilverRate, isSilverRateValid, silverRateAllowed } from "../services/pricing.js";
import { ledgerSign } from "../services/accounting-rules.js";
import { restockCancellation } from "../services/sales-cancellation.js";
import { computeTotals, round2 } from "../services/finance.js";

const lineSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().positive(),
  priceOverride: z.number().nonnegative().optional(),
  overrideReason: z.string().max(500).optional(),
});

const invoiceCreateSchema = z.object({
  customerId: z.string().uuid(),
  invoiceType: z.string().default("Tax Invoice"),
  paymentMethod: z.string().nullable().optional(),
  discount: z.number().nonnegative().default(0),
  silverRate: z.number().positive().optional(),
  notes: z.string().nullable().optional(),
  draft: z.boolean().default(false),
  source: z.enum(["Internal", "Shopify"]).default("Internal"),
  shopifyOrderId: z.string().nullable().optional(),
  amountPaid: z.number().nonnegative().default(0),
  lines: z.array(lineSchema).min(1),
});

const orderCreateSchema = z.object({
  customerId: z.string().uuid(),
  discount: z.number().nonnegative().default(0),
  silverRate: z.number().positive().optional(),
  notes: z.string().nullable().optional(),
  source: z.enum(["Internal", "Shopify"]).default("Internal"),
  shopifyOrderId: z.string().nullable().optional(),
  lines: z.array(lineSchema).min(1),
});

const legacyLineSchema = z.object({
  productId: z.string().uuid(), quantity: z.number().int().positive(), unitPrice: z.number().nonnegative(),
  lineTotal: z.number().nonnegative(), silverRate: z.number().nonnegative(),
});

const legacySaleSchema = z.object({
  customerId: z.string().uuid(), customerName: z.string().min(1),
  customerMobile: z.string().nullable().optional(), invoiceType: z.string().default("Tax Invoice"),
  paymentMethod: z.string().nullable().optional(), subtotal: z.number().nonnegative(), discount: z.number().nonnegative(),
  gstAmount: z.number().nonnegative(), roundOff: z.number(), grandTotal: z.number().nonnegative(),
  amountPaid: z.number().nonnegative(), silverRate: z.number().nonnegative(), notes: z.string().nullable().optional(),
  draft: z.boolean().default(false), source: z.enum(["Internal", "Shopify"]).default("Internal"),
  shopifyOrderId: z.string().nullable().optional(),
  lines: z.array(legacyLineSchema).min(1),
});

const confirmSchema = z.object({ amountPaid: z.number().nonnegative().default(0), paymentMethod: z.string().nullable().optional() });
const paymentSchema = z.object({ amount: z.number().positive(), method: z.string().min(1).default("Cash"), notes: z.string().max(500).optional() });
const cancelSchema = z.object({ reason: z.string().min(1).max(1000) });
const overrideSchema = z.object({ lineId: z.string().uuid(), unitPrice: z.number().nonnegative(), reason: z.string().min(1).max(500) });
export const orderStatusSchema = z.object({ action: z.enum(["Confirm", "Cancel"]), reason: z.string().max(1000).optional().nullable() });

export const salesRouter: RouterType = Router();

function hasPerm(req: AuthenticatedRequest, key: string): boolean {
  return req.auth?.permissions.has("*") || req.auth?.permissions.has(key) || false;
}

// Canonical pricing engine — our system controls pricing, never Shopify.
async function currentSilverRate(client: { query(text: string): Promise<{ rows: any[] }> }): Promise<number> {
  const rate = await getCurrentSilverRate(client);
  if (!isSilverRateValid(rate)) throw badRequest("Silver rate is not configured. Set a rate before creating an invoice.");
  return rate;
}

// Reads the configured silver rate outside a transaction for the authority
// gate (DEFECT-10A-02). Mirrors getCurrentSilverRate; null = not configured.
async function configuredRate(): Promise<number | null> {
  if (!pool) return null;
  const { rows } = await pool.query("select rate_per_gram from silver_rates order by effective_date desc, effective_time desc, created_at desc limit 1");
  const rate = rows[0]?.rate_per_gram;
  if (rate === null || rate === undefined || rate === "") return null;
  return isSilverRateValid(Number(rate)) ? Number(rate) : null;
}

type InvoiceLine = { productId: string; quantity: number; priceOverride?: number | undefined; overrideReason?: string | undefined };

// Build priced lines from products inside the active transaction (row-locked).
async function buildPricedLines(client: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }, lines: InvoiceLine[], rate: number) {
  const result: { product: any; unitPrice: number; quantity: number; lineTotal: number }[] = [];
  for (const line of lines) {
    const { rows } = await client.query("select * from products where id = $1 for update", [line.productId]);
    const product = rows[0];
    if (!product || product.status !== "Active") throw badRequest(`Product ${line.productId} is unavailable`);
    if (product.stock_qty < line.quantity) throw badRequest(`Insufficient stock for ${product.name}`);
    const unitPrice = line.priceOverride !== undefined ? round2(line.priceOverride) : calculateUnitPrice(product, rate);
    result.push({ product, unitPrice, quantity: line.quantity, lineTotal: round2(unitPrice * line.quantity) });
  }
  return result;
}

async function persistInvoiceAndStock(client: { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }, args: {
  input: { customerId: string; invoiceType: string; paymentMethod?: string | null; notes?: string | null; source: string; shopifyOrderId?: string | null; silverRate: number; amountPaid: number; discount: number };
  customer: { name: string; mobile: string | null };
  priced: { product: any; unitPrice: number; quantity: number; lineTotal: number }[];
  totals: ReturnType<typeof computeTotals>;
  userId: string | null;
}) {
  const { input, customer, priced, totals, userId } = args;
  const paymentStatus = input.amountPaid >= totals.grandTotal ? "Paid" : input.amountPaid > 0 ? "Partially Paid" : "Unpaid";
  const invoiceResult = await client.query(
    `insert into invoices (customer_id, customer_name, customer_mobile, invoice_type, status, payment_status, payment_method, subtotal, discount, gst_amount, round_off, grand_total, amount_paid, outstanding_balance, silver_rate, notes, source, shopify_order_id, salesperson_id, confirmed_at, confirmed_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,now(),$20) returning *`,
    [input.customerId, customer.name, customer.mobile, input.invoiceType, paymentStatus, paymentStatus, input.paymentMethod ?? null,
     totals.subtotal, totals.discount, totals.gstAmount, totals.roundOff, totals.grandTotal, input.amountPaid,
     Math.max(0, totals.grandTotal - input.amountPaid), input.silverRate, input.notes ?? null, input.source, input.shopifyOrderId ?? null, userId, userId],
  );
  const invoice = invoiceResult.rows[0];
  for (const line of priced) {
    const p = line.product;
    await client.query(
      `insert into invoice_items (invoice_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [invoice.id, p.id, p.sku, p.name, p.purity, p.gross_weight, p.net_weight, p.stone_weight, input.silverRate, p.making_charge, p.stone_charge, p.other_charge, p.gst_rate, line.quantity, line.unitPrice, line.lineTotal],
    );
    const updated = await client.query("update products set stock_qty = stock_qty - $1, sold_qty = sold_qty + $1, stock_updated_at = now() where id = $2 returning stock_qty", [line.quantity, p.id]);
    await client.query("insert into stock_movements (product_id, movement_type, quantity_change, resulting_qty, reference, reference_type, created_by) values ($1, 'Sale', $2, $3, $4, 'Invoice', $5)", [p.id, -line.quantity, updated.rows[0].stock_qty, invoice.invoice_number, userId]);
  }
  await client.query("update customers set total_purchases = total_purchases + $1, outstanding_balance = outstanding_balance + $2, loyalty_points = loyalty_points + floor($1 / 100) where id = $3", [totals.grandTotal, Math.max(0, totals.grandTotal - input.amountPaid), input.customerId]);
  if (input.amountPaid > 0) {
    await client.query(
      "insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, created_by) values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Incoming', 'Invoice Payment', $1, $2, $3, $4, $5, $6)",
      [customer.name, input.customerId, invoice.invoice_number, input.amountPaid, input.paymentMethod ?? "Cash", userId],
    );
    const sign = ledgerSign("Incoming", "Invoice Payment", input.amountPaid);
    await client.query(
      "insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Incoming Payment', $1, $2, $3, $4, $5)",
      [invoice.invoice_number, sign.debit, sign.credit, `Payment received on invoice ${invoice.invoice_number}`, userId],
    );
  }
  await client.query(
    "insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Confirmed Sales Invoice', $2, 'Invoice', $3, $4)",
    [userId, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, total: totals.grandTotal, source: input.source }), `Invoice ${invoice.invoice_number} confirmed — ₹${totals.grandTotal}`],
  );
  return invoice;
}

// ---------- Invoices ----------

// Create invoice. draft=true persists a Draft (no stock/payment/customer changes).
// Confirmed invoices run the full atomic flow: validate stock → invoice → items → stock movement → customer totals → payment → audit.
salesRouter.post("/api/sales/invoices", authenticate, requireScope("sales.invoice.create"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = invoiceCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid invoice payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const input = parsed.data;
  if (!input.draft && !hasPerm(req, "sales.invoice.confirm")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.confirm" });
  if (input.discount > 0 && !hasPerm(req, "sales.invoice.discount")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.discount" });
  if (input.amountPaid > 0 && !hasPerm(req, "sales.invoice.record_payment")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.record_payment" });
  for (const line of input.lines) {
    if (line.priceOverride !== undefined && !input.draft) return res.status(400).json({ success: false, message: "Price override is only allowed for draft invoices. Use an adjustment/credit note workflow for finalized invoices." });
    if (line.priceOverride !== undefined && !hasPerm(req, "sales.invoice.price_override")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.price_override" });
    if (line.priceOverride !== undefined && !line.overrideReason) return res.status(400).json({ success: false, message: "A reason is required for price overrides" });
  }
  if (input.silverRate !== undefined) {
    const configured = await configuredRate();
    if (!silverRateAllowed(input.silverRate, configured, hasPerm(req, "sales.invoice.price_override"))) {
      return res.status(configured === null ? 400 : 403).json({ success: false, message: configured === null ? "Silver rate is not configured. Set a rate before creating an invoice." : "Missing permission: sales.invoice.price_override" });
    }
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const customerResult = await client.query("select id, name, mobile, status from customers where id = $1 for no key update", [input.customerId]);
    if (!customerResult.rows[0]) throw badRequest("A valid customer is required for every sale");
    const customer = customerResult.rows[0];
    if (!input.draft && customer.status !== "Active") throw badRequest(`Customer ${customer.name} is inactive and cannot be used for a new sale`);
    const rate = input.silverRate ?? await currentSilverRate(client);
    if (input.draft) {
      const totals = { lines: [], subtotal: 0, discount: 0, gstAmount: 0, roundOff: 0, grandTotal: 0 };
      let grand = 0;
      const pricedForDraft: { product: any; unitPrice: number; quantity: number; lineTotal: number }[] = [];
      for (const line of input.lines) {
        const { rows } = await client.query("select * from products where id = $1", [line.productId]);
        const product = rows[0];
        if (!product || product.status !== "Active") throw badRequest(`Product ${line.productId} is unavailable`);
        const unitPrice = line.priceOverride !== undefined ? round2(line.priceOverride) : calculateUnitPrice(product, rate);
        const lineTotal = round2(unitPrice * line.quantity);
        grand += lineTotal;
        pricedForDraft.push({ product, unitPrice, quantity: line.quantity, lineTotal });
      }
      const draftTotals = computeTotals(pricedForDraft.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), input.discount);
      const invoiceResult = await client.query(
        `insert into invoices (customer_id, customer_name, customer_mobile, invoice_type, status, payment_status, subtotal, discount, gst_amount, round_off, grand_total, amount_paid, outstanding_balance, silver_rate, notes, source, shopify_order_id, salesperson_id)
         values ($1,$2,$3,$4,'Draft','Unpaid',$5,$6,$7,$8,$9,0,$9,$10,$11,$12,$13,$14) returning *`,
        [input.customerId, customer.name, customer.mobile, input.invoiceType, draftTotals.subtotal, draftTotals.discount, draftTotals.gstAmount, draftTotals.roundOff, draftTotals.grandTotal, rate, input.notes ?? null, input.source, input.shopifyOrderId ?? null, req.auth?.userId ?? null],
      );
      const invoice = invoiceResult.rows[0];
      for (const line of pricedForDraft) {
        const p = line.product;
        await client.query(
          `insert into invoice_items (invoice_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [invoice.id, p.id, p.sku, p.name, p.purity, p.gross_weight, p.net_weight, p.stone_weight, rate, p.making_charge, p.stone_charge, p.other_charge, p.gst_rate, line.quantity, line.unitPrice, line.lineTotal],
        );
      }
      await client.query(
        "insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Created Draft Invoice', $2, 'Invoice', $3, $4)",
        [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, total: draftTotals.grandTotal }), `Draft invoice ${invoice.invoice_number} created — ₹${draftTotals.grandTotal}`],
      );
      await client.query("commit");
      return res.status(201).json({ success: true, data: invoice });
    }
    const priced = await buildPricedLines(client, input.lines, rate);
    const totals = computeTotals(priced.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), input.discount);
    const invoice = await persistInvoiceAndStock(client, {
      input: {
        customerId: input.customerId,
        invoiceType: input.invoiceType,
        paymentMethod: input.paymentMethod ?? null,
        notes: input.notes ?? null,
        source: input.source,
        shopifyOrderId: input.shopifyOrderId ?? null,
        silverRate: rate,
        amountPaid: input.amountPaid,
        discount: input.discount,
      },
      customer,
      priced,
      totals,
      userId: req.auth?.userId ?? null,
    });
    await client.query("commit");
    res.status(201).json({ success: true, data: invoice });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Legacy endpoint kept for backward compatibility (createSale). The server
// remains authoritative: client line prices and totals are ignored and
// re-derived from the canonical engine, and a deviating silver rate requires
// price_override (DEFECT-10A-01/DEFECT-10A-02 regression).
salesRouter.post("/api/sales", authenticate, requireScope("sales.invoice.create"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = legacySaleSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid sale payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const sale = parsed.data;
  if (!sale.draft && !hasPerm(req, "sales.invoice.confirm")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.confirm" });
  if (sale.discount > 0 && !hasPerm(req, "sales.invoice.discount")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.discount" });
  if (sale.amountPaid > 0 && !hasPerm(req, "sales.invoice.record_payment")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.record_payment" });
  if (sale.silverRate > 0) {
    const configured = await configuredRate();
    if (!silverRateAllowed(sale.silverRate, configured, hasPerm(req, "sales.invoice.price_override"))) {
      return res.status(configured === null ? 400 : 403).json({ success: false, message: configured === null ? "Silver rate is not configured. Set a rate before creating a sale." : "Missing permission: sales.invoice.price_override" });
    }
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const customerResult = await client.query("select id, name, mobile, status from customers where id = $1 for no key update", [sale.customerId]);
    if (!customerResult.rows[0]) throw badRequest("A valid customer is required for every sale");
    const customer = customerResult.rows[0];
    if (!sale.draft && customer.status !== "Active") throw badRequest(`Customer ${customer.name} is inactive and cannot be used for a new sale`);
    const rate = sale.silverRate > 0 ? sale.silverRate : await currentSilverRate(client);
    const lines = sale.lines.map((l) => ({ productId: l.productId, quantity: l.quantity }));
    if (sale.draft) {
      const pricedForDraft: { product: any; unitPrice: number; quantity: number; lineTotal: number }[] = [];
      for (const line of lines) {
        const { rows } = await client.query("select * from products where id = $1", [line.productId]);
        const product = rows[0];
        if (!product || product.status !== "Active") throw badRequest(`Product ${line.productId} is unavailable`);
        const unitPrice = calculateUnitPrice(product, rate);
        pricedForDraft.push({ product, unitPrice, quantity: line.quantity, lineTotal: round2(unitPrice * line.quantity) });
      }
      const draftTotals = computeTotals(pricedForDraft.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), sale.discount);
      const invoiceResult = await client.query(
        `insert into invoices (customer_id, customer_name, customer_mobile, invoice_type, status, payment_status, subtotal, discount, gst_amount, round_off, grand_total, amount_paid, outstanding_balance, silver_rate, notes, source, shopify_order_id, salesperson_id)
         values ($1,$2,$3,$4,'Draft','Unpaid',$5,$6,$7,$8,$9,0,$9,$10,$11,$12,$13,$14) returning *`,
        [sale.customerId, customer.name, customer.mobile, sale.invoiceType, draftTotals.subtotal, draftTotals.discount, draftTotals.gstAmount, draftTotals.roundOff, draftTotals.grandTotal, rate, sale.notes ?? null, sale.source, sale.shopifyOrderId ?? null, req.auth?.userId ?? null],
      );
      const invoice = invoiceResult.rows[0];
      for (const line of pricedForDraft) {
        const p = line.product;
        await client.query(
          `insert into invoice_items (invoice_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [invoice.id, p.id, p.sku, p.name, p.purity, p.gross_weight, p.net_weight, p.stone_weight, rate, p.making_charge, p.stone_charge, p.other_charge, p.gst_rate, line.quantity, line.unitPrice, line.lineTotal],
        );
      }
      await client.query(
        "insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Created Draft Invoice', $2, 'Invoice', $3, $4)",
        [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, total: draftTotals.grandTotal }), `Draft invoice ${invoice.invoice_number} created — ₹${draftTotals.grandTotal}`],
      );
      await client.query("commit");
      return res.status(201).json({ success: true, data: invoice });
    }
    const priced = await buildPricedLines(client, lines, rate);
    const totals = computeTotals(priced.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), sale.discount);
    const invoice = await persistInvoiceAndStock(client, {
      input: {
        customerId: sale.customerId,
        invoiceType: sale.invoiceType,
        paymentMethod: sale.paymentMethod ?? null,
        notes: sale.notes ?? null,
        source: sale.source,
        shopifyOrderId: sale.shopifyOrderId ?? null,
        silverRate: rate,
        amountPaid: sale.amountPaid,
        discount: sale.discount,
      },
      customer,
      priced,
      totals,
      userId: req.auth?.userId ?? null,
    });
    await client.query("commit");
    res.status(201).json({ success: true, data: invoice });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

salesRouter.get("/api/sales/invoices/:id", authenticate, requireScope("sales.invoice.view", "i.salesperson_id"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.invoice.view", "i.salesperson_id", params);
    const invoiceResult = await pool.query(
      `select i.*,
        i.subtotal::float8 as subtotal, i.discount::float8 as discount, i.gst_amount::float8 as gst_amount,
        i.round_off::float8 as round_off, i.grand_total::float8 as grand_total, i.amount_paid::float8 as amount_paid,
        i.outstanding_balance::float8 as outstanding_balance, i.silver_rate::float8 as silver_rate,
        c.email, c.shopify_customer_id
       from invoices i left join customers c on c.id = i.customer_id where i.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`, params,
    );
    const invoice = invoiceResult.rows[0];
    if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found" });
    const itemsResult = await pool.query(
      `select id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate::float8 as silver_rate,
        making_charge::float8 as making_charge, stone_charge::float8 as stone_charge, other_charge::float8 as other_charge,
        gst_rate, quantity, unit_price::float8 as unit_price, line_total::float8 as line_total
       from invoice_items where invoice_id = $1 order by created_at`, [invoice.id],
    );
    const paymentsResult = await pool.query(
      `select id, payment_number, created_at as payment_date, payment_type, reference, amount::float8 as amount, payment_method, status, notes, created_by, created_at
       from payments where reference = $1 order by created_at`, [invoice.invoice_number],
    );
    res.json({ success: true, data: { invoice, items: itemsResult.rows, payments: paymentsResult.rows } });
  } catch (error) { next(error); }
});

// Confirm a Draft invoice — atomic: re-validate stock → deduct → stock movement → customer totals → payment → audit.
salesRouter.post("/api/sales/invoices/:id/confirm", authenticate, requireScope("sales.invoice.confirm"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = confirmSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid confirm payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const { amountPaid, paymentMethod } = parsed.data;
  if (amountPaid > 0 && !hasPerm(req, "sales.invoice.record_payment")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.record_payment" });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const invoiceParams: unknown[] = [req.params.id];
    const invoiceOwnerFilter = scopeFilter(req, "sales.invoice.confirm", "salesperson_id", invoiceParams);
    const invoiceResult = await client.query(`select * from invoices where id = $1${invoiceOwnerFilter ? ` and ${invoiceOwnerFilter}` : ""} for update`, invoiceParams);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");
    if (invoice.status !== "Draft") throw conflict(`Only draft invoices can be confirmed (current: ${invoice.status})`);
    const customerResult = await client.query("select id, name, mobile, status from customers where id = $1 for no key update", [invoice.customer_id]);
    if (!customerResult.rows[0]) throw badRequest("A valid customer is required for every sale");
    if (customerResult.rows[0].status !== "Active") throw badRequest(`Customer ${customerResult.rows[0].name} is inactive and cannot be used for a new sale`);
    const itemsResult = await client.query("select * from invoice_items where invoice_id = $1", [invoice.id]);
    for (const item of itemsResult.rows) {
      const productResult = await client.query("select * from products where id = $1 for update", [item.product_id]);
      const product = productResult.rows[0];
      if (!product || product.status !== "Active") throw badRequest(`Product ${item.name} is unavailable`);
      if (product.stock_qty < item.quantity) throw badRequest(`Insufficient stock for ${item.name}`);
      const updated = await client.query("update products set stock_qty = stock_qty - $1, sold_qty = sold_qty + $1, stock_updated_at = now() where id = $2 returning stock_qty", [item.quantity, product.id]);
      await client.query("insert into stock_movements (product_id, movement_type, quantity_change, resulting_qty, reference, reference_type, created_by) values ($1, 'Sale', $2, $3, $4, 'Invoice', $5)", [product.id, -item.quantity, updated.rows[0].stock_qty, invoice.invoice_number, req.auth?.userId ?? null]);
    }
    const paymentStatus = amountPaid >= Number(invoice.grand_total) ? "Paid" : amountPaid > 0 ? "Partially Paid" : "Unpaid";
    const updatedInvoice = await client.query(
      `update invoices set status = $2, payment_status = $3, amount_paid = $4, outstanding_balance = $5, payment_method = coalesce($6, payment_method), confirmed_at = now(), confirmed_by = $7, updated_at = now() where id = $1 returning *`,
      [invoice.id, paymentStatus, paymentStatus, amountPaid, Math.max(0, Number(invoice.grand_total) - amountPaid), paymentMethod, req.auth?.userId ?? null],
    );
    await client.query("update customers set total_purchases = total_purchases + $1, outstanding_balance = outstanding_balance + $2, loyalty_points = loyalty_points + floor($1 / 100) where id = $3", [Number(invoice.grand_total), Math.max(0, Number(invoice.grand_total) - amountPaid), invoice.customer_id]);
    if (amountPaid > 0) {
      await client.query("insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, created_by) values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Incoming', 'Invoice Payment', $1, $2, $3, $4, $5, $6)", [customerResult.rows[0].name, invoice.customer_id, invoice.invoice_number, amountPaid, paymentMethod ?? "Cash", req.auth?.userId ?? null]);
      const sign = ledgerSign("Incoming", "Invoice Payment", amountPaid);
      await client.query("insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Incoming Payment', $1, $2, $3, $4, $5)", [invoice.invoice_number, sign.debit, sign.credit, `Payment received on invoice ${invoice.invoice_number}`, req.auth?.userId ?? null]);
    }
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Confirmed Sales Invoice', $2, 'Invoice', $3, $4)", [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, fromStatus: "Draft", toStatus: paymentStatus }), `Invoice ${invoice.invoice_number} confirmed — ₹${invoice.grand_total}`]);
    await client.query("commit");
    res.json({ success: true, data: updatedInvoice.rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Record an additional payment against a confirmed invoice.
salesRouter.post("/api/sales/invoices/:id/payment", authenticate, requireScope("sales.invoice.record_payment"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = paymentSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid payment payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const { amount, method, notes } = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const invoiceParams: unknown[] = [req.params.id];
    const invoiceOwnerFilter = scopeFilter(req, "sales.invoice.record_payment", "salesperson_id", invoiceParams);
    const invoiceResult = await client.query(`select * from invoices where id = $1${invoiceOwnerFilter ? ` and ${invoiceOwnerFilter}` : ""} for update`, invoiceParams);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");
    if (["Cancelled", "Returned", "Draft"].includes(invoice.status)) throw conflict(`Payments cannot be recorded on ${invoice.status} invoices`);
    if (amount > Number(invoice.outstanding_balance) + 0.001) throw badRequest(`Payment exceeds the outstanding balance of ${invoice.outstanding_balance}`);
    const newPaid = round2(Number(invoice.amount_paid) + amount);
    const newOutstanding = round2(Number(invoice.grand_total) - newPaid);
    const newStatus = newOutstanding <= 0 ? "Paid" : "Partially Paid";
    const paymentResult = await client.query(
      "insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, status, notes, created_by) values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Incoming', 'Invoice Payment', $1, $2, $3, $4, $5, 'Completed', $6, $7) returning *",
      [invoice.customer_name, invoice.customer_id, invoice.invoice_number, amount, method, notes ?? null, req.auth?.userId ?? null],
    );
    await client.query("update invoices set amount_paid = $2, outstanding_balance = $3, payment_status = $4, status = $5, updated_at = now() where id = $1", [invoice.id, newPaid, newOutstanding, newStatus, newStatus]);
    if (invoice.customer_id) {
      await client.query("update customers set outstanding_balance = greatest(0, outstanding_balance - $1) where id = $2", [amount, invoice.customer_id]);
    }
    const sign = ledgerSign("Incoming", "Invoice Payment", amount);
    await client.query("insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Incoming Payment', $1, $2, $3, $4, $5)", [invoice.invoice_number, sign.debit, sign.credit, `Payment received on invoice ${invoice.invoice_number}` + (notes ? ` — ${notes}` : ""), req.auth?.userId ?? null]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Recorded Invoice Payment', $2, 'Invoice', $3, $4)", [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, amount, method, balance: newOutstanding }), `₹${amount} received on ${invoice.invoice_number} via ${method}`]);
    await client.query("commit");
    res.json({ success: true, data: { payment: paymentResult.rows[0], newOutstanding, paymentStatus: newStatus } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Controlled cancellation — restock, reverse customer totals, no hard delete.
salesRouter.post("/api/sales/invoices/:id/cancel", authenticate, requireScope("sales.invoice.cancel"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = cancelSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "A cancellation reason is required", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const { reason } = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const invoiceParams: unknown[] = [req.params.id];
    const invoiceOwnerFilter = scopeFilter(req, "sales.invoice.cancel", "salesperson_id", invoiceParams);
    const invoiceResult = await client.query(`select * from invoices where id = $1${invoiceOwnerFilter ? ` and ${invoiceOwnerFilter}` : ""} for update`, invoiceParams);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");
    if (["Cancelled", "Returned"].includes(invoice.status)) throw conflict(`Invoice is already ${invoice.status}`);
    // Gateway payments (Razorpay) are captured at the gateway — the ERP cannot
    // refund them (no faked gateway refunds). Refuse cancellation while a
    // captured gateway payment exists; the operator must refund at the Razorpay
    // dashboard first and the ERP records the manual refund on its side.
    const gatewayResult = await client.query(
      "select payment_number, gateway_payment_id from payments where reference = $1 and status = 'Completed' and gateway_payment_id is not null",
      [invoice.invoice_number],
    );
    if (gatewayResult.rows[0]) {
      throw conflict(`Invoice ${invoice.invoice_number} has a captured Razorpay payment (${gatewayResult.rows[0].gateway_payment_id}). Process the refund at the Razorpay dashboard before cancelling — the ERP does not fake gateway refunds.`);
    }
    // Manual payments (Cash/UPI/Bank) already received must be returned to the
    // customer at cancellation, minus any refunds already issued on prior
    // processed Sales Returns (money already handed back must not be returned
    // twice). Mirrors the sales-returns refund pattern (Outgoing/Refund payment
    // + reversal ledger entry + audit), all inside this same transaction.
    const priorRefundResult = await client.query(
      `select coalesce(sum(p.amount), 0)::float8 as refunded
       from payments p join sales_returns sr on sr.return_number = p.reference
       where sr.invoice_id = $1 and p.direction = 'Outgoing' and p.payment_type = 'Refund' and p.status = 'Completed'`,
      [invoice.id],
    );
    const priorRefunded = Number(priorRefundResult.rows[0]?.refunded ?? 0);
    const refundOnCancel = round2(Math.max(0, Number(invoice.amount_paid) - priorRefunded));
    if (refundOnCancel > 0.005) {
      await client.query(
        `insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, status, notes, payment_date, created_by)
         values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Outgoing', 'Refund', $1, $2, $3, $4, $5, 'Completed', $6, current_date, $7)`,
        [invoice.customer_name, invoice.customer_id ?? null, invoice.invoice_number, refundOnCancel, invoice.payment_method ?? "Cash",
         `Refund on cancelled invoice ${invoice.invoice_number}`, req.auth?.userId ?? null],
      );
      await client.query(
        "insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Invoice Cancellation Refund', $1, $2, 0, $3, $4)",
        [invoice.invoice_number, refundOnCancel, `Refund ₹${refundOnCancel} on cancelled invoice ${invoice.invoice_number}`, req.auth?.userId ?? null],
      );
      await client.query(
        "insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Recorded Cancellation Refund', $2, 'Invoice', $3, $4)",
        [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, refund: refundOnCancel }), `Refund ₹${refundOnCancel} recorded on cancelled invoice ${invoice.invoice_number}`],
      );
    }
    // Draft invoices never deducted stock nor updated customer totals (create draft=true),
    // so cancellation must not restock or debit the customer (DEFECT-10A-03).
    // Non-draft: restock the net (non-returned) quantity only — quantities already
    // returned on a prior Sales Return were restocked / reversed at that time
    // (BATCH-10C-S14), so restocking them again would double-count.
    if (invoice.status !== "Draft") {
      const itemsResult = await client.query("select id, product_id, quantity from invoice_items where invoice_id = $1", [invoice.id]);
      await restockCancellation(client, invoice, itemsResult.rows, req.auth?.userId ?? null);
      // Reverse the customer totals the confirmation added (BATCH-2): a
      // confirmed invoice credited total_purchases with the full grand total
      // and outstanding_balance with the unpaid portion. Cancellation undoes
      // those credits — minus any amount a processed Sales Return already
      // reversed, so nothing is double-counted. Mirrors the sales-returns
      // customer reversal (greatest(0, ...) keeps totals non-negative after
      // prior corrections). Draft invoices never credited the customer, so
      // the whole block is skipped for them.
      const returnedTotalsResult = await client.query(
        "select coalesce(sum(grand_total), 0)::float8 as returned_total from sales_returns where invoice_id = $1 and status = 'Processed'",
        [invoice.id],
      );
      const returnedTotal = Number(returnedTotalsResult.rows[0]?.returned_total ?? 0);
      const purchaseReversal = round2(Math.max(0, Number(invoice.grand_total) - returnedTotal));
      if (invoice.customer_id) {
        await client.query(
          "update customers set total_purchases = greatest(0, total_purchases - $1), outstanding_balance = greatest(0, outstanding_balance - $2) where id = $3",
          [purchaseReversal, Number(invoice.outstanding_balance), invoice.customer_id],
        );
      }
    }
    const updated = await client.query("update invoices set status = 'Cancelled', payment_status = 'Cancelled', outstanding_balance = 0, cancelled_at = now(), cancelled_by = $2, cancel_reason = $3, updated_at = now() where id = $1 returning *", [invoice.id, req.auth?.userId ?? null, reason]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Cancelled Sales Invoice', $2, 'Invoice', $3, $4)", [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, reason }), `Invoice ${invoice.invoice_number} cancelled — ${reason}`]);
    await client.query("commit");
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Price override on a line item — requires permission + reason, audited, invoice totals recomputed.
salesRouter.post("/api/sales/invoices/:id/price-override", authenticate, requireScope("sales.invoice.price_override"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = overrideSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid price override", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const { lineId, unitPrice, reason } = parsed.data;
  const client = await pool.connect();
  try {
    await client.query("begin");
    const invoiceParams: unknown[] = [req.params.id];
    const invoiceOwnerFilter = scopeFilter(req, "sales.invoice.price_override", "salesperson_id", invoiceParams);
    const invoiceResult = await client.query(`select * from invoices where id = $1${invoiceOwnerFilter ? ` and ${invoiceOwnerFilter}` : ""} for update`, invoiceParams);
    const invoice = invoiceResult.rows[0];
    if (!invoice) throw notFound("Invoice not found");
    if (invoice.status !== "Draft") throw conflict("Price override is only allowed for draft invoices. Use an adjustment/credit note workflow for finalized invoices.");
    const lineResult = await client.query("select * from invoice_items where id = $1 and invoice_id = $2 for update", [lineId, invoice.id]);
    const line = lineResult.rows[0];
    if (!line) throw notFound("Line item not found on this invoice");
    const newLineTotal = round2(unitPrice * line.quantity);
    await client.query("update invoice_items set unit_price = $1, line_total = $2 where id = $3", [unitPrice, newLineTotal, lineId]);
    const itemsResult = await client.query("select quantity, unit_price, gst_rate from invoice_items where invoice_id = $1", [invoice.id]);
    const totals = computeTotals(itemsResult.rows.map((r) => ({ unitPrice: Number(r.unit_price), quantity: Number(r.quantity), gstRate: Number(r.gst_rate) })), Number(invoice.discount));
    const updated = await client.query("update invoices set subtotal = $2, gst_amount = $3, round_off = $4, grand_total = $5, price_override_reason = $6, updated_at = now() where id = $1 returning *", [invoice.id, totals.subtotal, totals.gstAmount, totals.roundOff, totals.grandTotal, reason]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Override Price', $2, 'Invoice', $3, $4)", [req.auth?.userId ?? null, invoice.id, JSON.stringify({ invoiceNumber: invoice.invoice_number, line: line.name, sku: line.sku, oldPrice: Number(line.unit_price), newPrice: unitPrice, reason }), `Price override on ${line.sku} (${line.name}): ₹${line.unit_price} → ₹${unitPrice} — ${reason}`]);
    await client.query("commit");
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Printable invoice. Stays authenticated and RBAC-scoped: it must never be
// reachable by direct browser navigation (which carries no bearer token);
// the ERP fetches it through the authenticated API client instead.
salesRouter.get("/api/sales/invoices/:id/print", authenticate, requireScope("sales.invoice.print", "salesperson_id"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.invoice.print", "i.salesperson_id", params);
    const invoiceResult = await pool.query(
      `select i.invoice_number, i.invoice_type, to_char(i.invoice_date, 'YYYY-MM-DD') as invoice_date,
              i.status, i.payment_status,
              i.customer_name, i.customer_mobile, i.source, i.shopify_order_id, i.notes, i.silver_rate::float8 as silver_rate,
              i.subtotal::float8 as subtotal, i.discount::float8 as discount, i.gst_amount::float8 as gst_amount,
              i.round_off::float8 as round_off, i.grand_total::float8 as grand_total, i.amount_paid::float8 as amount_paid,
              i.outstanding_balance::float8 as outstanding_balance,
              c.billing_address, c.shipping_address, c.gst_number as customer_gst_number, c.email as customer_email
       from invoices i left join customers c on c.id = i.customer_id
       where i.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`, params,
    );
    const invoice = invoiceResult.rows[0];
    if (!invoice) return res.status(404).json({ success: false, message: "Invoice not found" });

    // One joined query for every line's image: no per-line request, and the
    // thumbnail always belongs to the exact product_id on that line.
    // Bound to req.params.id: the invoice projection above selects display
    // columns only, so invoice.id would be undefined and silently match no rows.
    const itemsResult = await pool.query(
      `select it.sku, it.name, it.purity,
              it.gross_weight::float8 as gross_weight, it.net_weight::float8 as net_weight, it.stone_weight::float8 as stone_weight,
              it.silver_rate::float8 as silver_rate, it.making_charge::float8 as making_charge,
              it.stone_charge::float8 as stone_charge, it.other_charge::float8 as other_charge,
              it.gst_rate::float8 as gst_rate, it.quantity,
              it.unit_price::float8 as unit_price, it.line_total::float8 as line_total,
              ${printItemImageSelect}
       from invoice_items it where it.invoice_id = $1 order by it.created_at`, [req.params.id],
    );

    const paymentsResult = await pool.query(
      `select payment_number, to_char(created_at, 'YYYY-MM-DD') as payment_date, payment_type, payment_method, reference,
              amount::float8 as amount, status
       from payments where reference = $1 order by created_at`, [invoice.invoice_number],
    );

    const settingsResult = await pool.query(
      "select setting_key, setting_value from settings where setting_key = any($1)", [PRINT_SETTING_KEYS],
    );

    const html = renderInvoiceDocument(
      invoice,
      itemsResult.rows,
      paymentsResult.rows,
      readPrintSettings(settingsResult.rows),
    );
    res.type("html").send(html);
  } catch (error) { next(error); }
});

// ---------- Sales Orders ----------

salesRouter.get("/api/sales/orders", authenticate, requireScope("sales.order.view", "o.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const status = req.query.status ? String(req.query.status) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const q = req.query.q ? String(req.query.q).trim() : null;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const conditions: string[] = [];
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "sales.order.view", "o.created_by", params);
    if (ownerFilter) conditions.push(ownerFilter);
    if (status) { params.push(status); conditions.push(`o.status = $${params.length}`); }
    if (source) { params.push(source); conditions.push(`o.source = $${params.length}`); }
    if (q) { params.push(`%${q}%`); conditions.push(`(o.order_number ilike $${params.length} or o.notes ilike $${params.length} or exists (select 1 from customers c where c.id = o.customer_id and (c.name ilike $${params.length} or c.mobile ilike $${params.length} or c.email ilike $${params.length})))`); }
    params.push(limit);
    const where = conditions.length ? ` where ${conditions.join(" and ")}` : "";
    const { rows } = await pool.query(
      `select o.*, o.grand_total::float8 as grand_total, o.advance_amount::float8 as advance_amount, o.subtotal::float8 as subtotal, o.discount::float8 as discount, o.gst_amount::float8 as gst_amount, o.round_off::float8 as round_off, o.silver_rate::float8 as silver_rate,
        (select count(*) from sales_order_items oi where oi.order_id = o.id) as item_count,
        c.name as customer_name, c.mobile as customer_mobile
       from sales_orders o left join customers c on c.id = o.customer_id${where}
       order by o.created_at desc limit $${params.length}`, params,
    );
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

salesRouter.post("/api/sales/orders", authenticate, requireScope("sales.order.create"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = orderCreateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid order payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const input = parsed.data;
  if (input.discount > 0 && !hasPerm(req, "sales.invoice.discount")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.discount" });
  for (const line of input.lines) {
    if (line.priceOverride !== undefined && !hasPerm(req, "sales.invoice.price_override")) return res.status(403).json({ success: false, message: "Missing permission: sales.invoice.price_override" });
    if (line.priceOverride !== undefined && !line.overrideReason) return res.status(400).json({ success: false, message: "A reason is required for price overrides" });
  }
  if (input.silverRate !== undefined) {
    const configured = await configuredRate();
    if (!silverRateAllowed(input.silverRate, configured, hasPerm(req, "sales.invoice.price_override"))) {
      return res.status(configured === null ? 400 : 403).json({ success: false, message: configured === null ? "Silver rate is not configured. Set a rate before creating an order." : "Missing permission: sales.invoice.price_override" });
    }
  }
  const client = await pool.connect();
  try {
    await client.query("begin");
    const customerResult = await client.query("select id, name, mobile, status from customers where id = $1 for no key update", [input.customerId]);
    if (!customerResult.rows[0]) throw badRequest("A valid customer is required for every order");
    const rate = input.silverRate ?? await currentSilverRate(client);
    const priced: { product: any; unitPrice: number; quantity: number; lineTotal: number }[] = [];
    for (const line of input.lines) {
      const { rows } = await client.query("select * from products where id = $1", [line.productId]);
      const product = rows[0];
      if (!product || product.status !== "Active") throw badRequest(`Product ${line.productId} is unavailable`);
      const unitPrice = line.priceOverride !== undefined ? round2(line.priceOverride) : calculateUnitPrice(product, rate);
      priced.push({ product, unitPrice, quantity: line.quantity, lineTotal: round2(unitPrice * line.quantity) });
    }
    const totals = computeTotals(priced.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), input.discount);
    const orderResult = await client.query(
      `insert into sales_orders (customer_id, status, grand_total, subtotal, discount, gst_amount, round_off, silver_rate, notes, source, shopify_order_id, created_by)
       values ($1, 'Draft', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
      [input.customerId, totals.grandTotal, totals.subtotal, totals.discount, totals.gstAmount, totals.roundOff, rate, input.notes ?? null, input.source, input.shopifyOrderId ?? null, req.auth?.userId ?? null],
    );
    const order = orderResult.rows[0];
    for (const line of priced) {
      const p = line.product;
      await client.query(
        `insert into sales_order_items (order_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [order.id, p.id, p.sku, p.name, p.purity, p.gross_weight, p.net_weight, p.stone_weight, rate, p.making_charge, p.stone_charge, p.other_charge, p.gst_rate, line.quantity, line.unitPrice, line.lineTotal],
      );
    }
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Created Sales Order', $2, 'Order', $3, $4)", [req.auth?.userId ?? null, order.id, JSON.stringify({ orderNumber: order.order_number, total: totals.grandTotal }), `Sales order ${order.order_number} created — ₹${totals.grandTotal}`]);
    await client.query("commit");
    res.status(201).json({ success: true, data: order });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

salesRouter.get("/api/sales/orders/:id", authenticate, requireScope("sales.order.view", "o.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.order.view", "o.created_by", params);
    const orderResult = await pool.query(
      `select o.*, o.grand_total::float8 as grand_total, o.advance_amount::float8 as advance_amount, o.subtotal::float8 as subtotal, o.discount::float8 as discount, o.gst_amount::float8 as gst_amount, o.round_off::float8 as round_off, o.silver_rate::float8 as silver_rate, c.name as customer_name, c.mobile as customer_mobile, c.email as customer_email
       from sales_orders o left join customers c on c.id = o.customer_id where o.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`, params,
    );
    const order = orderResult.rows[0];
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });
    const itemsResult = await pool.query(
      `select id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate::float8 as silver_rate, making_charge::float8 as making_charge, stone_charge::float8 as stone_charge, other_charge::float8 as other_charge, gst_rate, quantity, unit_price::float8 as unit_price, line_total::float8 as line_total
       from sales_order_items where order_id = $1 order by created_at`, [order.id],
    );
    res.json({ success: true, data: { order, items: itemsResult.rows } });
  } catch (error) { next(error); }
});

// Printable sales order. Reuses the sales.order.view scope rather than adding a
// print-only permission: printing exposes the same columns the detail view
// already returns, so it grants no access the viewer does not already have.
salesRouter.get("/api/sales/orders/:id/print", authenticate, requireScope("sales.order.view", "o.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const params: unknown[] = [req.params.id];
    const ownerFilter = scopeFilter(req, "sales.order.view", "o.created_by", params);
    const orderResult = await pool.query(
      `select o.order_number, to_char(o.order_date, 'YYYY-MM-DD') as order_date, o.status, o.source, o.shopify_order_id, o.notes,
              o.subtotal::float8 as subtotal, o.discount::float8 as discount, o.gst_amount::float8 as gst_amount,
              o.round_off::float8 as round_off, o.grand_total::float8 as grand_total, o.advance_amount::float8 as advance_amount,
              c.name as customer_name, c.mobile as customer_mobile, c.billing_address, c.gst_number as customer_gst_number
       from sales_orders o left join customers c on c.id = o.customer_id
       where o.id = $1${ownerFilter ? ` and ${ownerFilter}` : ""}`, params,
    );
    const order = orderResult.rows[0];
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    const itemsResult = await pool.query(
      `select it.sku, it.name, it.purity,
              it.net_weight::float8 as net_weight, it.gst_rate::float8 as gst_rate, it.quantity,
              it.unit_price::float8 as unit_price, it.line_total::float8 as line_total,
              ${printItemImageSelect}
       from sales_order_items it where it.order_id = $1 order by it.created_at`, [req.params.id],
    );

    const settingsResult = await pool.query(
      "select setting_key, setting_value from settings where setting_key = any($1)", [PRINT_SETTING_KEYS],
    );

    const html = renderSalesOrderDocument(
      order,
      itemsResult.rows,
      readPrintSettings(settingsResult.rows),
    );
    res.type("html").send(html);
  } catch (error) { next(error); }
});

// Confirm or cancel an order.
salesRouter.post("/api/sales/orders/:id/status", authenticate, requireScope("sales.order.view"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = orderStatusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid order action", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const { action, reason } = parsed.data;
  const perm = action === "Confirm" ? "sales.order.confirm" : "sales.order.cancel";
  if (!hasPerm(req, perm)) return res.status(403).json({ success: false, message: `Missing permission: ${perm}` });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const orderParams: unknown[] = [req.params.id];
    const orderOwnerFilter = scopeFilter(req, "sales.order.view", "created_by", orderParams);
    const orderResult = await client.query(`select * from sales_orders where id = $1${orderOwnerFilter ? ` and ${orderOwnerFilter}` : ""} for update`, orderParams);
    const order = orderResult.rows[0];
    if (!order) throw notFound("Order not found");
    if (action === "Confirm" && order.status !== "Draft") throw conflict(`Only draft orders can be confirmed (current: ${order.status})`);
    if (action === "Cancel" && order.status === "Converted") throw conflict("Converted orders cannot be cancelled");
    const nextStatus = action === "Confirm" ? "Confirmed" : "Cancelled";
    const updated = await client.query(
      `update sales_orders set status = $2, ${action === "Confirm" ? "confirmed_at = now(), confirmed_by = $3" : "cancelled_at = now(), cancelled_by = $3"} , notes = coalesce($4, notes), updated_at = now() where id = $1 returning *`,
      [order.id, nextStatus, req.auth?.userId ?? null, reason ?? null],
    );
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', $2, $3, 'Order', $4, $5)", [req.auth?.userId ?? null, action === "Confirm" ? "Confirmed Sales Order" : "Cancelled Sales Order", order.id, JSON.stringify({ orderNumber: order.order_number, toStatus: nextStatus, reason }), `Sales order ${order.order_number} ${action.toLowerCase()}ed`]);
    await client.query("commit");
    res.json({ success: true, data: updated.rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});

// Convert a Confirmed order into a Confirmed invoice (atomic stock deduction + customer totals).
salesRouter.post("/api/sales/orders/:id/convert", authenticate, requireScope("sales.order.convert_invoice"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const orderParams: unknown[] = [req.params.id];
    const orderOwnerFilter = scopeFilter(req, "sales.order.convert_invoice", "created_by", orderParams);
    const orderResult = await client.query(`select * from sales_orders where id = $1${orderOwnerFilter ? ` and ${orderOwnerFilter}` : ""} for update`, orderParams);
    const order = orderResult.rows[0];
    if (!order) throw notFound("Order not found");
    if (order.status !== "Confirmed") throw conflict(`Only confirmed orders can be converted (current: ${order.status})`);
    const customerResult = await client.query("select id, name, mobile, status from customers where id = $1 for no key update", [order.customer_id]);
    if (!customerResult.rows[0]) throw badRequest("A valid customer is required for every sale");
    if (customerResult.rows[0].status !== "Active") throw badRequest(`Customer ${customerResult.rows[0].name} is inactive and cannot be used for a new sale`);
    const itemsResult = await client.query("select * from sales_order_items where order_id = $1", [order.id]);
    const invoiceResult = await client.query(
      `insert into invoices (customer_id, customer_name, customer_mobile, invoice_type, status, payment_status, subtotal, discount, gst_amount, round_off, grand_total, amount_paid, outstanding_balance, silver_rate, notes, source, shopify_order_id, salesperson_id, confirmed_at, confirmed_by)
       values ($1,$2,$3,'Tax Invoice','Unpaid','Unpaid',$4,$5,$6,$7,$8,0,$8,$9,$10,$11,$12,$13,now(),$14) returning *`,
      [order.customer_id, customerResult.rows[0].name, customerResult.rows[0].mobile, Number(order.subtotal), Number(order.discount), Number(order.gst_amount), Number(order.round_off), Number(order.grand_total), Number(order.silver_rate), order.notes, order.source, order.shopify_order_id ?? null, req.auth?.userId ?? null, req.auth?.userId ?? null],
    );
    const invoice = invoiceResult.rows[0];
    for (const item of itemsResult.rows) {
      await client.query(
        `insert into invoice_items (invoice_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [invoice.id, item.product_id, item.sku, item.name, item.purity, item.gross_weight, item.net_weight, item.stone_weight, item.silver_rate, item.making_charge, item.stone_charge, item.other_charge, item.gst_rate, item.quantity, item.unit_price, item.line_total],
      );
      if (item.product_id) {
        const productResult = await client.query("select * from products where id = $1 for update", [item.product_id]);
        const product = productResult.rows[0];
        if (product && product.status === "Active" && product.stock_qty >= item.quantity) {
          const updated = await client.query("update products set stock_qty = stock_qty - $1, sold_qty = sold_qty + $1, stock_updated_at = now() where id = $2 returning stock_qty", [item.quantity, item.product_id]);
          await client.query("insert into stock_movements (product_id, movement_type, quantity_change, resulting_qty, reference, reference_type, created_by) values ($1, 'Sale', $2, $3, $4, 'Invoice', $5)", [item.product_id, -item.quantity, updated.rows[0].stock_qty, invoice.invoice_number, req.auth?.userId ?? null]);
        } else {
          throw badRequest(`Insufficient stock or inactive product for ${item.name}`);
        }
      }
    }
    await client.query("update customers set total_purchases = total_purchases + $1, outstanding_balance = outstanding_balance + $2, loyalty_points = loyalty_points + floor($1 / 100) where id = $3", [Number(order.grand_total), Number(order.grand_total), order.customer_id]);
    await client.query("update sales_orders set status = 'Converted', updated_at = now() where id = $1", [order.id]);
    await client.query("insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Converted Order to Invoice', $2, 'Order', $3, $4)", [req.auth?.userId ?? null, order.id, JSON.stringify({ orderNumber: order.order_number, invoiceNumber: invoice.invoice_number }), `Order ${order.order_number} converted to invoice ${invoice.invoice_number}`]);
    await client.query("commit");
    res.status(201).json({ success: true, data: invoice });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    next(error);
  } finally {
    client.release();
  }
});
