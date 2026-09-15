import { Router, type Router as RouterType } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { authenticate, requirePermission, type AuthenticatedRequest } from "../middleware/authorization.js";
import { listStockMovements } from "../services/stock-movements.js";
import { patchEntries } from "../utils/patch-entries.js";

export const catalogRouter: RouterType = Router();

export const HANDLE_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function slugifyHandle(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "product";
}

export function normalizeTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const trimmed = tag.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export async function productHandleExists(
  db: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  handle: string,
  excludeId?: string,
): Promise<boolean> {
  const { rows } = excludeId
    ? await db.query("select 1 from products where handle = $1 and id <> $2", [handle, excludeId])
    : await db.query("select 1 from products where handle = $1", [handle]);
  return rows.length > 0;
}

const productSchema = z.object({
  name: z.string().trim().min(1), sku: z.string().trim().min(1), barcode: z.string().trim().nullable().optional(),
  category: z.string().trim().min(1).default("Silver"), collection: z.string().trim().nullable().optional(),
  purity: z.string().trim().min(1).default("92.5"), gross_weight: z.number().nonnegative().default(0),
  net_weight: z.number().nonnegative().default(0), stone_weight: z.number().nonnegative().default(0),
  making_charge: z.number().nonnegative().default(0), stone_charge: z.number().nonnegative().default(0),
  other_charge: z.number().nonnegative().default(0), hallmark: z.string().trim().nullable().optional(),
  gst_rate: z.number().nonnegative().default(3), stock_qty: z.number().int().nonnegative().default(0),
  min_stock_qty: z.number().int().nonnegative().default(5), status: z.enum(["Active", "Inactive"]).default("Active"),
  description: z.string().trim().max(5000).default(""),
  compare_at_price: z.number().positive().nullable().optional(),
  vendor: z.string().trim().max(200).nullable().optional(),
  product_type: z.string().trim().max(200).nullable().optional(),
  handle: z.string().trim().regex(HANDLE_REGEX, "Handle must be URL-safe (lowercase letters, digits and hyphens)").max(200).nullable().optional(),
  tags: z.array(z.string().trim().max(100)).max(100).optional(),
});

const collectionSchema = z.object({
  name: z.string().trim().min(1),
  handle: z.string().trim().regex(HANDLE_REGEX, "Handle must be URL-safe (lowercase letters, digits and hyphens)").max(200).nullable().optional(),
});

const productCollectionsSchema = z.object({
  collectionIds: z.array(z.string().uuid()).optional(),
});
catalogRouter.get("/api/products", authenticate, requirePermission("inventory.product.view"), async (_req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const { rows } = await pool.query(`
      select p.*,
        p.gross_weight::float8 as gross_weight,
        p.net_weight::float8 as net_weight,
        p.stone_weight::float8 as stone_weight,
        p.making_charge::float8 as making_charge,
        p.stone_charge::float8 as stone_charge,
        p.other_charge::float8 as other_charge,
        p.gst_rate::float8 as gst_rate,
        p.compare_at_price::float8 as compare_at_price
      from products p
      where p.status = 'Active'
      order by p.name
    `);
    res.json({ success: true, data: rows });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post("/api/products", authenticate, requirePermission("inventory.product.create"), async (req, res, next) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid product payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const p = parsed.data;
    const tags = normalizeTags(p.tags);
    let handle: string | null = null;
    if (p.handle) {
      if (await productHandleExists(pool, p.handle)) {
        return res.status(400).json({ success: false, message: `Handle already exists: ${p.handle}` });
      }
      handle = p.handle;
    } else {
      const { rows } = await pool.query("select handle from products where handle is not null");
      const existing = new Set((rows as { handle: string }[]).map((r) => r.handle));
      let candidate = slugifyHandle(p.name);
      for (let i = 2; existing.has(candidate); i++) candidate = `${slugifyHandle(p.name)}-${i}`;
      handle = candidate;
    }
    const { rows } = await pool.query(
      `insert into products (name, sku, barcode, category, collection, purity, gross_weight, net_weight, stone_weight, making_charge, stone_charge, other_charge, hallmark, gst_rate, stock_qty, min_stock_qty, status, description, compare_at_price, vendor, product_type, handle, tags, stock_updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,now()) returning *`,
      [p.name, p.sku, p.barcode || null, p.category, p.collection || null, p.purity, p.gross_weight, p.net_weight, p.stone_weight, p.making_charge, p.stone_charge, p.other_charge, p.hallmark || null, p.gst_rate, p.stock_qty, p.min_stock_qty, p.status, p.description, p.compare_at_price ?? null, p.vendor ?? null, p.product_type ?? null, handle, tags],
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505") {
      return res.status(400).json({ success: false, message: "Handle already exists: a product with that handle already exists" });
    }
    next(error);
  }
});

catalogRouter.put("/api/products/:id", authenticate, requirePermission("inventory.product.edit"), async (req, res, next) => {
  const parsed = productSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid product payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  if (parsed.data.tags !== undefined) parsed.data.tags = normalizeTags(parsed.data.tags);
  const entries = patchEntries(req.body, parsed.data).filter(([key]) => key !== "stock_updated_at");
  if (!entries.length) return res.status(400).json({ success: false, message: "No product fields supplied" });
  try {
    if (parsed.data.handle && await productHandleExists(pool, parsed.data.handle, String(req.params.id))) {
      return res.status(400).json({ success: false, message: `Handle already exists: ${parsed.data.handle}` });
    }
    const values = entries.map(([, value]) => value ?? null);
    const set = entries.map(([key], index) => `${key} = $${index + 1}`).join(", ");
    const { rows } = await pool.query(`update products set ${set}, stock_updated_at = now() where id = $${values.length + 1} returning *`, [...values, req.params.id]);
    if (!rows[0]) return res.status(404).json({ success: false, message: "Product not found" });
    res.json({ success: true, data: rows[0] });
  } catch (error) { next(error); }
});

const bulkDeleteSchema = z.object({ ids: z.array(z.string().uuid()).optional() });

async function deleteProductRows(client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }, id: string) {
  await client.query("update invoice_items set product_id = null where product_id = $1", [id]);
  await client.query("delete from stock_movements where product_id = $1", [id]);
  await client.query("delete from product_price_snapshots where product_id = $1", [id]);
  await client.query("delete from products where id = $1", [id]);
}

catalogRouter.delete("/api/products/:id", authenticate, requirePermission("inventory.product.archive"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const id = String(req.params.id);
    await client.query("begin");
    const { rows } = await client.query("select id from products where id = $1", [id]);
    if (!rows[0]) {
      await client.query("rollback");
      client.release();
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    await deleteProductRows(client, id);
    await client.query("insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks) values ($1, 'Inventory', 'Deleted product', 'Products', $2, $3, $4)", [req.auth?.userId ?? null, id, JSON.stringify({ id }), `Deleted product ${id}`]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { id } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.post("/api/products/bulk-delete", authenticate, requirePermission("inventory.product.archive"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = bulkDeleteSchema.safeParse(req.body ?? {});
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid bulk delete payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const targetIds = parsed.data.ids?.length
      ? (await client.query("select id from products where id = any($1::uuid[])", [parsed.data.ids])).rows.map((row) => (row as { id: string }).id)
      : (await client.query("select id from products")).rows.map((row) => (row as { id: string }).id);
    for (const id of targetIds) {
      await deleteProductRows(client, id);
    }
    await client.query("insert into activity_logs (user_id, module, action, record_type, new_value, remarks) values ($1, 'Inventory', 'Deleted products', 'Products', $2, $3)", [req.auth?.userId ?? null, JSON.stringify({ deleted: targetIds.length }), `Deleted ${targetIds.length} product(s)`]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { deleted: targetIds.length } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.get("/api/collections", authenticate, requirePermission("inventory.product.view"), async (_req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const { rows } = await pool.query(`
      select c.id, c.name, c.handle, c.shopify_collection_id, c.created_at,
        (select count(*) from product_collection_items pci where pci.collection_id = c.id) as product_count
      from product_collections c
      order by c.name
    `);
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

catalogRouter.post("/api/collections", authenticate, requirePermission("inventory.product.edit"), async (req, res, next) => {
  const parsed = collectionSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid collection payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const { rows } = await pool.query(
      "insert into product_collections (name, handle) values ($1, $2) returning *",
      [parsed.data.name, parsed.data.handle ?? slugifyHandle(parsed.data.name)],
    );
    res.status(201).json({ success: true, data: rows[0] });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505") {
      return res.status(400).json({ success: false, message: `Collection name already exists: ${parsed.data.name}` });
    }
    next(error);
  }
});

catalogRouter.put("/api/collections/:id", authenticate, requirePermission("inventory.product.edit"), async (req, res, next) => {
  const parsed = collectionSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid collection payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const entries = patchEntries(req.body, parsed.data);
  if (!entries.length) return res.status(400).json({ success: false, message: "No collection fields supplied" });
  try {
    const values = entries.map(([, value]) => value ?? null);
    const set = entries.map(([key], index) => `${key} = $${index + 1}`).join(", ");
    const { rows } = await pool.query(`update product_collections set ${set} where id = $${values.length + 1} returning *`, [...values, req.params.id]);
    if (!rows[0]) return res.status(404).json({ success: false, message: "Collection not found" });
    res.json({ success: true, data: rows[0] });
  } catch (error) { next(error); }
});

catalogRouter.delete("/api/collections/:id", authenticate, requirePermission("inventory.product.edit"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const id = String(req.params.id);
    await client.query("begin");
    const { rows } = await client.query("delete from product_collections where id = $1 returning id, name", [id]);
    if (!rows[0]) {
      await client.query("rollback");
      client.release();
      return res.status(404).json({ success: false, message: "Collection not found" });
    }
    await client.query("insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks) values ($1, 'Inventory', 'Deleted collection', 'ProductCollections', $2, $3, $4)", [req.auth?.userId ?? null, id, JSON.stringify(rows[0]), "Collection deleted (product membership rows cascade)"]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.get("/api/products/:id/collections", authenticate, requirePermission("inventory.product.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const { rows } = await pool.query(`
      select c.id, c.name, c.handle, c.shopify_collection_id, c.created_at
      from product_collection_items pci
      join product_collections c on c.id = pci.collection_id
      where pci.product_id = $1
      order by c.name
    `, [req.params.id]);
    res.json({ success: true, data: rows });
  } catch (error) { next(error); }
});

catalogRouter.put("/api/products/:id/collections", authenticate, requirePermission("inventory.product.edit"), async (req, res, next) => {
  const parsed = productCollectionsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid collection ids payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const productId = String(req.params.id);
    const collectionIds = parsed.data.collectionIds ? [...new Set(parsed.data.collectionIds)] : [];
    await client.query("begin");
    const { rows: productRows } = await client.query("select id from products where id = $1", [productId]);
    if (!productRows[0]) {
      await client.query("rollback");
      client.release();
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    if (collectionIds.length) {
      const { rows: valid } = await client.query("select id from product_collections where id = any($1::uuid[])", [collectionIds]);
      if ((valid as { id: string }[]).length !== collectionIds.length) {
        await client.query("rollback");
        client.release();
        return res.status(400).json({ success: false, message: "Invalid collection id(s)" });
      }
      await client.query("delete from product_collection_items where product_id = $1", [productId]);
      for (const collectionId of collectionIds) {
        await client.query("insert into product_collection_items (product_id, collection_id) values ($1, $2)", [productId, collectionId]);
      }
    } else {
      await client.query("delete from product_collection_items where product_id = $1", [productId]);
    }
    const { rows } = await client.query(`
      select c.id, c.name, c.handle, c.shopify_collection_id, c.created_at
      from product_collection_items pci
      join product_collections c on c.id = pci.collection_id
      where pci.product_id = $1
      order by c.name
    `, [productId]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: rows });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.get("/api/products/:id/movements", authenticate, requirePermission("inventory.product.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const limit = Number(req.query.limit);
    const data = await listStockMovements(pool, {
      productId: req.params.id,
      movementType: req.query.movementType ? String(req.query.movementType) : null,
      startDate: req.query.from ? String(req.query.from) : null,
      endDate: req.query.to ? String(req.query.to) : null,
      limit: Number.isFinite(limit) ? limit : null,
    });
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

catalogRouter.get("/api/invoices", authenticate, requirePermission("sales.invoice.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const status = req.query.status ? String(req.query.status) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const payment = req.query.payment ? String(req.query.payment) : null;
    const customerId = req.query.customerId ? String(req.query.customerId) : null;
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    const q = req.query.q ? String(req.query.q).trim() : null;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (status) { params.push(status); conditions.push(`i.status = $${params.length}`); }
    if (source) { params.push(source); conditions.push(`i.source = $${params.length}`); }
    if (payment) { params.push(payment); conditions.push(`i.payment_status = $${params.length}`); }
    if (customerId) { params.push(customerId); conditions.push(`i.customer_id = $${params.length}`); }
    if (from) { params.push(from); conditions.push(`i.invoice_date >= $${params.length}`); }
    if (to) { params.push(to); conditions.push(`i.invoice_date <= $${params.length}`); }
    if (q) {
      params.push(`%${q}%`);
      conditions.push(`(i.invoice_number ilike $${params.length} or i.customer_name ilike $${params.length} or i.customer_mobile ilike $${params.length} or i.shopify_order_id ilike $${params.length}
        or c.email ilike $${params.length}
        or exists (select 1 from invoice_items ii where ii.invoice_id = i.id and (ii.sku ilike $${params.length} or ii.name ilike $${params.length})))`);
    }
    params.push(limit, offset);
    const where = conditions.length ? ` where ${conditions.join(" and ")}` : "";
    const { rows } = await pool.query(`
      select i.*,
        i.subtotal::float8 as subtotal, i.discount::float8 as discount,
        i.gst_amount::float8 as gst_amount, i.round_off::float8 as round_off,
        i.grand_total::float8 as grand_total, i.amount_paid::float8 as amount_paid,
        i.outstanding_balance::float8 as outstanding_balance, i.silver_rate::float8 as silver_rate,
        (select count(*) from invoice_items ii where ii.invoice_id = i.id) as item_count,
        c.email, c.shopify_customer_id
      from invoices i left join customers c on c.id = i.customer_id${where}
      order by i.created_at desc limit $${params.length - 1} offset $${params.length}
    `, params);
    res.json({ success: true, data: rows });
  } catch (error) {
    next(error);
  }
});
