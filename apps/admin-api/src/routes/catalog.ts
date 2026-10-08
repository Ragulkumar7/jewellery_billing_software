import { Router, type Request, type Router as RouterType } from "express";
import { z } from "zod";
import Busboy from "busboy";
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { authenticate, requireScope, scopeFilter, type AuthenticatedRequest } from "../middleware/authorization.js";
import { HttpError } from "../middleware/http-error.js";
import { mediaUploadLimiter } from "../middleware/rate-limit.js";
import { listStockMovements } from "../services/stock-movements.js";
import { nextBarcode } from "../services/barcode-generate.js";
import { normalizeBarcodeInput, parseBarcodeInput, resolveBarcodeForWrite } from "../services/barcode.js";
import { escapeCsv } from "./customers.js";
import { patchEntries } from "../utils/patch-entries.js";
import { createShopifyClient, uploadProductImage } from "@repo/shopify";
import { env } from "@repo/config/env";
import { MAX_MEDIA_BYTES, normalizeImage, sanitizeAlt, sanitizeFilename, validateUpload } from "../services/media.js";
import {
  MAX_PRODUCT_IMAGES,
  deleteProductMedia,
  listProductMedia,
  reorderProductMedia,
  updateProductMediaAlt,
  uploadProductMedia,
  type ShopifyMediaPort,
  type MediaTxn,
} from "../services/product-media.js";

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

// A date-range query param must be a real YYYY-MM-DD calendar date. The
// round-trip check rejects impossible dates like 2026-02-30 (JS rolls them
// over instead of failing), so a malformed param gets a 400 rather than a PG
// cast error surfacing as a 500.
export function isValidDateParam(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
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

export const productSchema = z.object({
  name: z.string().trim().min(1), sku: z.string().trim().min(1), barcode: z.string().nullable().optional(),
  category: z.string().trim().min(1).default("Silver"), collection: z.string().trim().nullable().optional(),
  purity: z.string().trim().min(1).default("92.5").refine((v) => v === "92.5", { message: "Purity must be 92.5 (Sterling Silver)" }), gross_weight: z.number().nonnegative().default(0),
  net_weight: z.number().nonnegative().default(0), stone_weight: z.number().nonnegative().default(0),
  making_charge: z.number().nonnegative().default(0), stone_charge: z.number().nonnegative().default(0),
  other_charge: z.number().nonnegative().default(0), hallmark: z.string().trim().nullable().optional(),
  gst_rate: z.number().nonnegative().default(3).refine((v) => v === 3, { message: "GST rate must be 3%" }), stock_qty: z.number().int().nonnegative().default(0),
  min_stock_qty: z.number().int().nonnegative().default(5), status: z.enum(["Active", "Inactive"]).default("Active"),
  description: z.string().trim().max(5000).default(""),
  compare_at_price: z.number().positive().nullable().optional(),
  vendor: z.string().trim().max(200).nullable().optional(),
  product_type: z.string().trim().max(200).nullable().optional(),
  handle: z.string().trim().regex(HANDLE_REGEX, "Handle must be URL-safe (lowercase letters, digits and hyphens)").max(200).nullable().optional(),
  tags: z.array(z.string().trim().max(100)).max(100).optional(),
  // S2.6: derived into Shopify seo at sync time by shopify.ts buildSeoInput (fallback: name / first-160 chars).
  seo_title: z.string().trim().max(70, "SEO title must be at most 70 characters").nullable().optional(),
  seo_description: z.string().trim().max(320, "SEO description must be at most 320 characters").nullable().optional(),
});

const collectionSchema = z.object({
  name: z.string().trim().min(1),
  handle: z.string().trim().regex(HANDLE_REGEX, "Handle must be URL-safe (lowercase letters, digits and hyphens)").max(200).nullable().optional(),
});

const productCollectionsSchema = z.object({
  collectionIds: z.array(z.string().uuid()).optional(),
});
catalogRouter.get("/api/products", authenticate, requireScope("inventory.product.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    // Optional limit: the frontend depends on the full active catalog for
    // client-side search/sort, so the default stays unbounded, but a caller
    // that passes ?limit gets a hard cap of 1000 (no unbounded batches).
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? null : Math.min(1000, Math.max(1, Number(rawLimit) || 1000));
    const { rows } = await pool.query(`
      select p.*,
        p.gross_weight::float8 as gross_weight,
        p.net_weight::float8 as net_weight,
        p.stone_weight::float8 as stone_weight,
        p.making_charge::float8 as making_charge,
        p.stone_charge::float8 as stone_charge,
        p.other_charge::float8 as other_charge,
        p.gst_rate::float8 as gst_rate,
        p.compare_at_price::float8 as compare_at_price,
        pm.thumb_url as thumb_url
      from products p
      left join product_media pm on pm.product_id = p.id and pm.position = 0
      where p.status = 'Active'
      order by p.name
      ${limit === null ? "" : "limit $1"}
    `, limit === null ? [] : [limit]);
    res.json({ success: true, data: rows });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post("/api/products", authenticate, requireScope("inventory.product.create"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = productSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid product payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const p = parsed.data;
  const barcodeDecision = resolveBarcodeForWrite(p.barcode);
  if (barcodeDecision.action === "invalid") {
    return res.status(400).json({ success: false, message: barcodeDecision.message });
  }
  const client = await pool.connect();
  try {
    const tags = normalizeTags(p.tags);
    let handle: string | null = null;
    if (p.handle) {
      if (await productHandleExists(client, p.handle)) {
        await client.query("rollback").catch(() => undefined);
        client.release();
        return res.status(400).json({ success: false, message: `Handle already exists: ${p.handle}` });
      }
      handle = p.handle;
    } else {
      const { rows } = await client.query("select handle from products where handle is not null");
      const existing = new Set((rows as { handle: string }[]).map((r) => r.handle));
      let candidate = slugifyHandle(p.name);
      for (let i = 2; existing.has(candidate); i++) candidate = `${slugifyHandle(p.name)}-${i}`;
      handle = candidate;
    }
    await client.query("begin");
    // A newly created product is a new sellable SKU, so it always ends up with a
    // scannable barcode: the caller's value when supplied and valid, otherwise
    // one allocated from the database sequence. nextval must run in this same
    // transaction as the insert so the value is bound to the row it lands on.
    const barcode = barcodeDecision.action === "assign" ? barcodeDecision.value : await nextBarcode(client);
    const { rows } = await client.query(
      `insert into products (name, sku, barcode, category, collection, purity, gross_weight, net_weight, stone_weight, making_charge, stone_charge, other_charge, hallmark, gst_rate, stock_qty, min_stock_qty, status, description, compare_at_price, vendor, product_type, handle, tags, seo_title, seo_description, stock_updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,now()) returning *`,
      [p.name, p.sku, barcode, p.category, p.collection || null, p.purity, p.gross_weight, p.net_weight, p.stone_weight, p.making_charge, p.stone_charge, p.other_charge, p.hallmark || null, p.gst_rate, p.stock_qty, p.min_stock_qty, p.status, p.description, p.compare_at_price ?? null, p.vendor ?? null, p.product_type ?? null, handle, tags, p.seo_title ?? null, p.seo_description ?? null],
    );
    await client.query(
      "insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks) values ($1, 'Inventory', 'Created Product', 'Products', $2, $3, $4)",
      [req.auth?.userId ?? null, rows[0].id, JSON.stringify({ name: p.name, sku: p.sku, barcode, purity: p.purity, gstRate: p.gst_rate }), `Product ${p.name} (${p.sku}) created with barcode ${barcode}`],
    );
    await client.query("commit");
    client.release();
    res.status(201).json({ success: true, data: rows[0] });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505") {
      // A unique violation here is a duplicate SKU, barcode or handle. These are
      // conflicting input values, not malformed ones, so they are 409s — and the
      // message must name the real conflict rather than always blaming the handle.
      const constraint = (error as { constraint?: string }).constraint ?? "";
      const field = constraint.includes("barcode") ? "barcode" : constraint.includes("sku") ? "SKU" : "handle";
      return res.status(409).json({ success: false, message: `A product with this ${field} already exists` });
    }
    next(error);
  }
});

catalogRouter.put("/api/products/:id", authenticate, requireScope("inventory.product.edit"), async (req: AuthenticatedRequest, res, next) => {
  const parsed = productSchema.partial().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid product payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  // A barcode identifies a physical item that may already have printed labels in
  // the field. Rejecting the change here — rather than quietly ignoring it or
  // applying it — is deliberate: silent acceptance would leave printed labels
  // and the database disagreeing, and a silent drop would look like a success
  // that never happened. Replacement is the audited PUT /api/products/:id/barcode.
  if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "barcode")) {
    return res.status(400).json({
      success: false,
      message: "Barcode cannot be changed through this endpoint. Use PUT /api/products/:id/barcode to replace it.",
    });
  }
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
    await pool.query(
      "insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks) values ($1, 'Inventory', 'Updated Product', 'Products', $2, $3, $4)",
      [req.auth?.userId ?? null, rows[0].id, JSON.stringify(Object.fromEntries(entries)), `Product ${rows[0].name} (${rows[0].sku}) updated`],
    );
    res.json({ success: true, data: rows[0] });
  } catch (error) { next(error); }
});

const barcodeReplacementSchema = z.object({ barcode: z.string() });

// Registered ahead of `/api/products/:id/collections` so the literal `barcode`
// segment can never be swallowed by that uuid-parameterised route.
catalogRouter.get("/api/products/barcode/:barcode", authenticate, requireScope("inventory.product.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  // A scanner sends whatever the label says, so normalize before validating to
  // let a lowercase or whitespace-padded scan still resolve the same product.
  const parsed = parseBarcodeInput(normalizeBarcodeInput(String(req.params.barcode)));
  if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
  try {
    // Exact match only. `products_barcode_key` is a unique btree, so this is an
    // index seek rather than a scan, and a partial or case-insensitive match is
    // never an option: two different barcodes must not resolve to one product.
    const { rows } = await pool.query(
      `select p.*,
         (p.stock_qty - p.reserved_qty)::int as available_qty,
         p.gross_weight::float8 as gross_weight,
         p.net_weight::float8 as net_weight,
         p.stone_weight::float8 as stone_weight,
         p.making_charge::float8 as making_charge,
         p.stone_charge::float8 as stone_charge,
         p.other_charge::float8 as other_charge,
         p.gst_rate::float8 as gst_rate,
         p.compare_at_price::float8 as compare_at_price
       from products p
       where p.barcode = $1`,
      [parsed.value],
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: `No product found for barcode ${parsed.value}` });
    res.json({ success: true, data: rows[0] });
  } catch (error) { next(error); }
});

catalogRouter.put("/api/products/:id/barcode", authenticate, requireScope("inventory.product.edit"), async (req: AuthenticatedRequest, res, next) => {
  const payload = barcodeReplacementSchema.safeParse(req.body);
  if (!payload.success) return res.status(400).json({ success: false, message: "Invalid barcode payload", issues: payload.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const parsed = parseBarcodeInput(normalizeBarcodeInput(payload.data.barcode));
  if (!parsed.ok) return res.status(400).json({ success: false, message: parsed.message });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const id = String(req.params.id);
    // Row-locked for the transaction so a concurrent replacement on the same
    // product cannot interleave with this one's audit entry.
    const current = await client.query("select id, sku, name, barcode from products where id = $1 for update", [id]);
    if (!current.rows[0]) {
      await client.query("rollback").catch(() => undefined);
      client.release();
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const previous = current.rows[0].barcode as string | null;
    if (previous === parsed.value) {
      await client.query("rollback").catch(() => undefined);
      client.release();
      return res.json({ success: true, data: { id, barcode: parsed.value, changed: false } });
    }
    const { rows } = await client.query("update products set barcode = $1 where id = $2 returning id, sku, name, barcode", [parsed.value, id]);
    await client.query(
      "insert into activity_logs (user_id, module, action, record_type, record_id, previous_value, new_value, remarks) values ($1, 'Inventory', 'Replaced Barcode', 'Products', $2, $3, $4, $5)",
      [req.auth?.userId ?? null, id, JSON.stringify({ barcode: previous }), JSON.stringify({ barcode: parsed.value }), `Barcode for ${current.rows[0].sku} replaced: ${previous ?? "(none)"} -> ${parsed.value}`],
    );
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { ...rows[0], changed: true } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505") {
      return res.status(409).json({ success: false, message: "A product with this barcode already exists" });
    }
    next(error);
  }
});

// Per-product generation. Replacement cannot cover this: `parseBarcodeInput`
// deliberately refuses the system `OPL` namespace, so the audited PUT above only
// accepts caller-supplied codes. This reuses the create path's allocator under
// the same row lock and audit trail, so the label UI can fill exactly one gap
// and a generated code is still attributable to a user.
catalogRouter.post("/api/products/:id/barcode/generate", authenticate, requireScope("inventory.product.edit"), async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    await client.query("begin");
    const id = String(req.params.id);
    const current = await client.query("select id, sku, name, barcode from products where id = $1 for update", [id]);
    if (!current.rows[0]) {
      await client.query("rollback").catch(() => undefined);
      client.release();
      return res.status(404).json({ success: false, message: "Product not found" });
    }
    const previous = current.rows[0].barcode as string | null;
    // Never overwrite a code that may already be on printed stock. Clearing
    // one is a deliberate, audited replacement through the PUT route.
    if (previous !== null) {
      await client.query("rollback").catch(() => undefined);
      client.release();
      return res.status(409).json({ success: false, message: `This product already has barcode ${previous}. Replace it through the barcode replacement endpoint if the code is wrong.` });
    }
    const barcode = await nextBarcode(client);
    const { rows } = await client.query("update products set barcode = $1 where id = $2 returning id, sku, name, barcode", [barcode, id]);
    await client.query(
      "insert into activity_logs (user_id, module, action, record_type, record_id, previous_value, new_value, remarks) values ($1, 'Inventory', 'Generated Barcode', 'Products', $2, $3, $4, $5)",
      [req.auth?.userId ?? null, id, JSON.stringify({ barcode: null }), JSON.stringify({ barcode }), `Barcode generated for ${current.rows[0].sku}: ${barcode}`],
    );
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { ...rows[0], changed: true } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "23505") {
      return res.status(409).json({ success: false, message: "A product with this barcode already exists" });
    }
    next(error);
  }
});

catalogRouter.get("/api/products/export", authenticate, requireScope("inventory.product.view"), async (_req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const { rows } = await pool.query(
      `select sku, barcode, name, category, purity, gross_weight, net_weight, stone_weight,
         making_charge, stone_charge, other_charge, gst_rate, stock_qty, reserved_qty, status
       from products
       order by sku`,
    );
    // Every cell goes through escapeCsv: product names are free text and would
    // otherwise let a leading =, +, - or @ execute as a formula in Excel/Sheets.
    const header = ["SKU", "Barcode", "Name", "Category", "Purity", "Gross Weight", "Net Weight", "Stone Weight", "Making Charge", "Stone Charge", "Other Charge", "GST Rate", "Stock Qty", "Reserved Qty", "Status"];
    const body = rows.map((row: Record<string, unknown>) =>
      header.map((_, index) => escapeCsv(Object.values(row)[index])).join(","),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="products.csv"');
    res.send([header.join(","), ...body].join("\n"));
  } catch (error) { next(error); }
});

const bulkDeleteSchema = z.object({ ids: z.array(z.string().uuid()).optional() });

async function archiveProductRows(client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }, id: string) {
  await client.query("update products set status = 'Inactive', stock_updated_at = now() where id = $1", [id]);
}

catalogRouter.delete("/api/products/:id", authenticate, requireScope("inventory.product.archive"), async (req: AuthenticatedRequest, res, next) => {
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
    await archiveProductRows(client, id);
    await client.query("insert into activity_logs (user_id, module, action, record_type, record_id, new_value, remarks) values ($1, 'Inventory', 'Archived product', 'Products', $2, $3, $4)", [req.auth?.userId ?? null, id, JSON.stringify({ id, status: 'Inactive' }), `Archived product ${id} (historical records preserved)`]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { id } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.post("/api/products/bulk-delete", authenticate, requireScope("inventory.product.archive"), async (req: AuthenticatedRequest, res, next) => {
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
      await archiveProductRows(client, id);
    }
    await client.query("insert into activity_logs (user_id, module, action, record_type, new_value, remarks) values ($1, 'Inventory', 'Archived products', 'Products', $2, $3)", [req.auth?.userId ?? null, JSON.stringify({ archived: targetIds.length }), `Archived ${targetIds.length} product(s) (historical records preserved)`]);
    await client.query("commit");
    client.release();
    res.json({ success: true, data: { deleted: targetIds.length } });
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    client.release();
    return next(error);
  }
});

catalogRouter.get("/api/collections", authenticate, requireScope("inventory.product.view"), async (_req, res, next) => {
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

catalogRouter.post("/api/collections", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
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

catalogRouter.put("/api/collections/:id", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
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

catalogRouter.delete("/api/collections/:id", authenticate, requireScope("inventory.product.edit"), async (req: AuthenticatedRequest, res, next) => {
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

catalogRouter.get("/api/products/:id/collections", authenticate, requireScope("inventory.product.view"), async (req, res, next) => {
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

catalogRouter.put("/api/products/:id/collections", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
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

catalogRouter.get("/api/products/:id/movements", authenticate, requireScope("inventory.product.view", "sm.created_by"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const limit = Number(req.query.limit);
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "inventory.product.view", "sm.created_by", params);
    const data = await listStockMovements(pool, {
      productId: typeof req.params.id === "string" ? req.params.id : null,
      movementType: req.query.movementType ? String(req.query.movementType) : null,
      startDate: req.query.from ? String(req.query.from) : null,
      endDate: req.query.to ? String(req.query.to) : null,
      createdBy: ownerFilter ? (params[0] as string) : null,
      limit: Number.isFinite(limit) ? limit : null,
    });
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

catalogRouter.get("/api/invoices", authenticate, requireScope("sales.invoice.view", "i.salesperson_id"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const status = req.query.status ? String(req.query.status) : null;
    const source = req.query.source ? String(req.query.source) : null;
    const payment = req.query.payment ? String(req.query.payment) : null;
    const customerId = req.query.customerId ? String(req.query.customerId) : null;
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    if (from && !isValidDateParam(from)) return res.status(400).json({ success: false, message: "Invalid 'from' date; expected YYYY-MM-DD" });
    if (to && !isValidDateParam(to)) return res.status(400).json({ success: false, message: "Invalid 'to' date; expected YYYY-MM-DD" });
    if (from && to && from > to) return res.status(400).json({ success: false, message: "Invalid date range; 'from' must not be after 'to'" });
    const q = req.query.q ? String(req.query.q).trim() : null;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
    const offset = Math.max(0, Number(req.query.offset || 0));
    const conditions: string[] = [];
    const params: unknown[] = [];
    const ownerFilter = scopeFilter(req, "sales.invoice.view", "i.salesperson_id", params);
    if (ownerFilter) conditions.push(ownerFilter);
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
        to_char(i.invoice_date,'YYYY-MM-DD') as invoice_date,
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

// ---- Product media (S2.3) ----------------------------------------------------

// pg PoolClient speaks SQL strings, not begin/commit/rollback methods. This
// adapter presents the transaction-capable MediaTxn interface the product-media
// orchestrators require, so they stay testable against an in-memory stand-in.
function mediaTxn(client: PoolClient): MediaTxn {
  return {
    query: async (text, params) => ({ rows: (await client.query(text, params)).rows }),
    begin: async () => void (await client.query("begin")),
    commit: async () => void (await client.query("commit")),
    rollback: async () => void (await client.query("rollback")),
  };
}

type ParsedMediaUpload = {
  alt: string;
  file: { filename: string; buffer: Buffer } | null;
};

// Busboy multipart parser: at most one image <=\u200b10MB plus an optional alt field.
// fileSize overshoot fires the stream 'limit' event -> 413; a second file fires
// filesLimit -> 400. Everything else stays an HttpError for the route handler.
function parseMediaUpload(req: Request): Promise<ParsedMediaUpload> {
  return new Promise((resolve, reject) => {
    const bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: MAX_MEDIA_BYTES, fields: 20, fieldSize: 4 * 1024, parts: 32 } });
    let alt = "";
    let file: { filename: string; buffer: Buffer } | null = null;
    let fileTooLarge = false;
    bb.on("field", (name, value) => {
      if (name === "alt") alt = String(value);
    });
    bb.on("file", (_name, stream, info) => {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk) => chunks.push(chunk as Buffer));
      stream.on("limit", () => { fileTooLarge = true; stream.resume(); });
      stream.on("end", () => {
        if (!fileTooLarge) file = { filename: info.filename, buffer: Buffer.concat(chunks) };
      });
    });
    bb.on("fieldsLimit", () => reject(new HttpError(400, "Too many form fields")));
    bb.on("filesLimit", () => reject(new HttpError(400, "Only one image file may be uploaded at a time")));
    bb.on("error", (err) => reject(err));
    bb.on("close", () => {
      if (fileTooLarge) return reject(new HttpError(413, `Image exceeds the ${MAX_MEDIA_BYTES / (1024 * 1024)}MB upload limit`));
      resolve({ alt, file });
    });
    req.pipe(bb);
  });
}

const mediaReorderSchema = z.object({ orderedIds: z.array(z.string().uuid()).min(1).max(MAX_PRODUCT_IMAGES) });
const mediaAltSchema = z.object({ alt: z.string().max(255) });

catalogRouter.post("/api/products/:id/media", authenticate, requireScope("inventory.product.edit"), mediaUploadLimiter, async (req: Request, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  if (!env.SHOPIFY_STORE_DOMAIN || !env.SHOPIFY_ADMIN_ACCESS_TOKEN) {
    return res.status(503).json({ success: false, message: "Shopify is not configured: set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN" });
  }

  let parsed: ParsedMediaUpload;
  try {
    parsed = await parseMediaUpload(req);
  } catch (error) {
    return next(error);
  }
  if (!parsed.file) return res.status(400).json({ success: false, message: "No image file was uploaded" });

  const client = await pool.connect();
  try {
    const productId = String(req.params.id);
    const detected = validateUpload(parsed.file.buffer);
    const image = await normalizeImage({ buffer: parsed.file.buffer, detected });
    const shopify = createShopifyClient({ storeDomain: env.SHOPIFY_STORE_DOMAIN, accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN, apiVersion: env.SHOPIFY_API_VERSION, ...(env.SHOPIFY_REQUEST_TIMEOUT_MS ? { timeoutMs: env.SHOPIFY_REQUEST_TIMEOUT_MS } : {}) });
    const port: ShopifyMediaPort = {
      upload: ({ buffer, filename, contentType: mimeType, alt }) => uploadProductImage(shopify, { buffer, filename, mimeType, alt }),
    };
    const row = await uploadProductMedia({
      db: mediaTxn(client),
      port,
      productId,
      image,
      alt: sanitizeAlt(parsed.alt),
      filename: sanitizeFilename(parsed.file.filename),
    });
    res.status(201).json({ success: true, data: row });
  } catch (error) {
    next(error);
  } finally {
    client.release();
  }
});

catalogRouter.get("/api/products/:id/media", authenticate, requireScope("inventory.product.view"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  try {
    const productId = String(req.params.id);
    const { rows } = await pool.query("select id from products where id = $1", [productId]);
    if (!rows[0]) return res.status(404).json({ success: false, message: "Product not found" });
    const data = await listProductMedia(pool, productId);
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

catalogRouter.delete("/api/products/:id/media/:mediaId", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const deleted = await deleteProductMedia({
      db: mediaTxn(client),
      productId: String(req.params.id),
      mediaId: String(req.params.mediaId),
    });
    res.json({ success: true, data: deleted });
  } catch (error) {
    next(error);
  } finally {
    client.release();
  }
});

catalogRouter.patch("/api/products/:id/media/reorder", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
  const parsed = mediaReorderSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid orderedIds payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const data = await reorderProductMedia({ db: mediaTxn(client), productId: String(req.params.id), orderedIds: parsed.data.orderedIds });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  } finally {
    client.release();
  }
});

catalogRouter.patch("/api/products/:id/media/:mediaId", authenticate, requireScope("inventory.product.edit"), async (req, res, next) => {
  const parsed = mediaAltSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Invalid alt payload", issues: parsed.error.issues });
  if (!pool) return res.status(503).json({ success: false, message: "DATABASE_URL is not configured" });
  const client = await pool.connect();
  try {
    const data = await updateProductMediaAlt({
      db: mediaTxn(client),
      productId: String(req.params.id),
      mediaId: String(req.params.mediaId),
      alt: sanitizeAlt(parsed.data.alt),
    });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  } finally {
    client.release();
  }
});
