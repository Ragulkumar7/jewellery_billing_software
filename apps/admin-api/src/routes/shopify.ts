import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response, type Router as RouterType } from 'express';
import { createShopifyClient, ShopifyApiError, type ShopifyConfig } from '@repo/shopify';
import { env } from '@repo/config/env';
import { pool } from '../db/pool.js';
import { authenticate, requireScope, type AuthenticatedRequest } from '../middleware/authorization.js';
import { HttpError } from '../middleware/http-error.js';
import { calculateFinalPrice, calculateUnitPrice, getCurrentSilverRate, isSilverRateValid, type PriceComponents } from '../services/pricing.js';
import { normalizeTags, slugifyHandle } from './catalog.js';
import { computeTotals, round2 } from '../services/finance.js';

const protectedRouter: RouterType = Router();
const webhookRouter: RouterType = Router();
const scopeSchema = new Set(['products', 'inventory', 'orders', 'customers', 'collections', 'everything']);

const shopQuery = `query ShopStatus { shop { name myshopifyDomain } }`;
export const productQuery = `query Products($cursor: String) {
  products(first: 250, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      id title status descriptionHtml vendor productType handle tags seo { title description }
      media(first: 50) { edges { node { id alt } } }
      collections(first: 50) { edges { node { id } } }
      variants(first: 10) { edges { node { id sku price barcode compareAtPrice inventoryQuantity inventoryItem { id tracked } metafields(namespace: "jewellery", first: 20) { edges { node { key value } } } } } }
    } }
  }
}`;
const collectionsQuery = `query Collections($cursor: String) {
  collections(first: 250, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges { node { id handle title } }
  }
}`;
const customerQuery = `query Customers($cursor: String) {
  customers(first: 250, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges { node { id displayName firstName lastName email phone numberOfOrders amountSpent { amount } } }
  }
}`;
const orderQuery = `query Orders($cursor: String) {
  orders(first: 100, sortKey: CREATED_AT, reverse: true, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      id name createdAt displayFinancialStatus displayFulfillmentStatus
      totalPriceSet { shopMoney { amount currencyCode } }
      customer { id displayName email }
      lineItems(first: 100) { edges { node { sku quantity } } }
    } }
  }
}`;
// Fallback for stores whose plan does not approve the Customer object (PII):
// orders still sync fully, just without customer details.
const orderQueryNoCustomer = `query Orders($cursor: String) {
  orders(first: 100, sortKey: CREATED_AT, reverse: true, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    edges { node {
      id name createdAt displayFinancialStatus displayFulfillmentStatus
      totalPriceSet { shopMoney { amount currencyCode } }
      lineItems(first: 100) { edges { node { sku quantity } } }
    } }
  }
}`;
const locationsQuery = `query Locations { locations(first: 10) { edges { node { id name } } } }`;
export const productSetMutation = `mutation ProductSet($identifier: ProductSetIdentifiers, $input: ProductSetInput!, $key: String!) {
  productSet(identifier: $identifier, input: $input) @idempotent(key: $key) {
    product { id title status variants(first: 10) { edges { node { id sku price inventoryItem { id } } } } media(first: 50) { edges { node { id alt } } } }
    userErrors { field message }
  }
}`;
const collectionCreateMutation = `mutation CollectionCreate($input: CollectionCreateInput!) {
  collectionCreate(collection: $input) {
    collection { id handle title }
    userErrors { field message }
  }
}`;
const metafieldsSetMutation = `mutation MetafieldsSet($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    userErrors { field message }
  }
}`;
const productInventoryQuery = `query ProductInventory($id: ID!) {
  product(id: $id) { variants(first: 1) { edges { node { id sku inventoryItem { id } } } } }
}`;
const inventoryItemSkuMutation = `mutation UpdateInventoryItem($id: ID!, $input: InventoryItemInput!, $key: String!) {
  inventoryItemUpdate(id: $id, input: $input) @idempotent(key: $key) { inventoryItem { id sku } userErrors { field message } }
}`;
const inventoryQuantityMutation = `mutation SetInventory($input: InventorySetQuantitiesInput!, $key: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $key) { userErrors { field message } }
}`;

type PageInfo = { hasNextPage: boolean; endCursor: string | null };
type EdgeResult<T> = { pageInfo: PageInfo; edges: { node: T }[] };

type ShopifyVariant = { id: string; sku: string | null; price: string; barcode: string | null; compareAtPrice: string | null; grams: number | null; inventoryQuantity: number | null; inventoryItem: { id: string; tracked: boolean } | null; metafields: { edges: { node: { key: string; value: string } }[] } };
type ShopifyProduct = { id: string; title: string; status: string; descriptionHtml: string | null; vendor: string | null; productType: string | null; handle: string | null; tags: string[]; seo: { title: string | null; description: string | null } | null; media: { edges: { node: { id: string; alt: string | null } }[] }; collections: { edges: { node: { id: string } }[] }; variants: { edges: { node: ShopifyVariant }[] } };
type ShopifyProductResponse = { products: { pageInfo: PageInfo; edges: { node: ShopifyProduct }[] } };
type ShopifyCollection = { id: string; handle: string; title: string };
type ShopifyCollectionsResponse = { collections: { pageInfo: PageInfo; edges: { node: ShopifyCollection }[] } };
type ShopifyCustomer = { id: string; displayName: string; firstName: string | null; lastName: string | null; email: string | null; phone: string | null; numberOfOrders: string; amountSpent: { amount: string } };
type ShopifyCustomerResponse = { customers: { pageInfo: PageInfo; edges: { node: ShopifyCustomer }[] } };
type ShopifyOrder = { id: string; name: string; createdAt: string; displayFinancialStatus: string; displayFulfillmentStatus: string | null; totalPriceSet: { shopMoney: { amount: string; currencyCode: string } }; customer: { id: string; displayName: string; email: string | null } | null; lineItems: { edges: { node: { sku: string | null; quantity: number } }[] } };
type ShopifyOrderNoCustomer = Omit<ShopifyOrder, 'customer'>;
type ShopifyOrderResponse = { orders: { pageInfo: PageInfo; edges: { node: ShopifyOrder }[] } };
type ShopifyProductSetResponse = { productSet: { product: { id: string; title: string; status: string; variants: { edges: { node: { id: string; sku: string | null; price: string; inventoryItem: { id: string } | null } }[] }; media: { edges: { node: { id: string; alt: string | null } }[] } } | null; userErrors: { field: string[] | null; message: string }[] } };

type SkuMatch = {
  sku: string;
  productId: string;
  variantId: string;
  inventoryItemId: string | null;
  price: number;
  barcode: string | null;
  compareAtPrice: string | null;
  inventoryQuantity: number | null;
  inventoryTracked: boolean | null;
  status: string;
  productTitle: string;
  descriptionHtml: string | null;
  vendor: string | null;
  productType: string | null;
  handle: string | null;
  tags: string[];
  seo: { title: string | null; description: string | null } | null;
  media: { id: string; alt: string | null }[];
  collectionIds: string[];
  jewelleryMetafields: Map<string, string>;
};

type LogInput = {
  type: string;
  name: string;
  status: 'Synced' | 'Failed' | 'Flagged' | 'Skipped' | 'Pending';
  error?: string | null;
  direction?: 'import' | 'export';
  operation?: string;
  entityId?: string | null;
  shopifyId?: string | null;
  shopifyProductId?: string | null;
  shopifyVariantId?: string | null;
  shopifyInventoryItemId?: string | null;
  attempts?: number;
  startedAt?: string | null;
  completedAt?: string | null;
};

async function fetchAllPages<T>(fetchPage: (cursor: string | null) => Promise<EdgeResult<T>>): Promise<T[]> {
  const nodes: T[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 500; page += 1) {
    const result = await fetchPage(cursor);
    nodes.push(...result.edges.map((edge) => edge.node));
    if (!result.pageInfo.hasNextPage || !result.pageInfo.endCursor) break;
    cursor = result.pageInfo.endCursor;
  }
  return nodes;
}

async function fetchAllShopifyProducts(client: ReturnType<typeof createShopifyClient>): Promise<ShopifyProduct[]> {
  return fetchAllPages<ShopifyProduct>((cursor) =>
    client.query<ShopifyProductResponse>(productQuery, cursor ? { cursor } : undefined).then((data) => ({ pageInfo: data.products.pageInfo, edges: data.products.edges })),
  );
}

export function buildSkuMap(products: ShopifyProduct[]): Map<string, SkuMatch> {
  const map = new Map<string, SkuMatch>();
  for (const product of products) {
    for (const variantEdge of product.variants.edges) {
      const variant = variantEdge.node;
      const sku = variant.sku?.trim();
      if (!sku) continue;
      map.set(sku.toLowerCase(), {
        sku,
        productId: product.id,
        variantId: variant.id,
        inventoryItemId: variant.inventoryItem?.id ?? null,
        price: Number(variant.price) || 0,
        barcode: variant.barcode ?? null,
        compareAtPrice: variant.compareAtPrice ?? null,
        inventoryQuantity: variant.inventoryQuantity,
        inventoryTracked: variant.inventoryItem?.tracked ?? null,
        status: product.status,
        productTitle: product.title,
        descriptionHtml: product.descriptionHtml ?? null,
        vendor: product.vendor ?? null,
        productType: product.productType ?? null,
        handle: product.handle ?? null,
        tags: Array.isArray(product.tags) ? product.tags : [],
        seo: product.seo ? { title: product.seo.title ?? null, description: product.seo.description ?? null } : null,
        media: Array.isArray(product.media?.edges) ? product.media.edges.map((edge) => edge.node) : [],
        collectionIds: Array.isArray(product.collections?.edges) ? product.collections.edges.map((edge) => edge.node.id) : [],
        jewelleryMetafields: new Map((variant.metafields?.edges ?? []).map((edge) => [edge.node.key, edge.node.value])),
      });
    }
  }
  return map;
}

async function getSilverRate(): Promise<number> {
  if (!pool) throw new HttpError(503, 'DATABASE_URL is not configured');
  const rate = await getCurrentSilverRate(pool);
  if (!isSilverRateValid(rate)) throw new HttpError(400, 'Silver rate is not configured. Set a rate before syncing prices.');
  return rate;
}

export function setsEqual(a: Iterable<string>, b: Iterable<string>): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) if (!setB.has(item)) return false;
  return true;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function plainTextToHtml(text: string): string {
  return text.split(/\r?\n/).map((line) => `<p>${escapeHtml(line)}</p>`).join('');
}

export function buildDescriptionHtml(product: Record<string, any>): string {
  const description = String(product.description ?? '').trim();
  if (description) return plainTextToHtml(description);
  const grams = Number(product.net_weight || 0);
  return [
    product.category ? `Category: ${product.category}` : null,
    product.purity ? `Purity: ${product.purity}` : null,
    product.collection ? `Collection: ${product.collection}` : null,
    grams > 0 ? `Net Weight: ${grams}g` : null,
  ].filter((line): line is string => Boolean(line)).map((line) => `<p>${escapeHtml(line)}</p>`).join('');
}

export function buildJewelleryMetafields(product: Record<string, any>, variantId: string): Record<string, unknown>[] {
  const metafields: Record<string, unknown>[] = [];
  const push = (key: string, type: string, value: unknown) => {
    const text = value === null || value === undefined ? '' : String(value).trim();
    if (!text) return;
    metafields.push({ ownerId: variantId, namespace: 'jewellery', type, key, value: text });
  };
  push('purity', 'single_line_text_field', product.purity);
  push('gross_weight', 'number_decimal', Number(product.gross_weight) > 0 ? String(Number(product.gross_weight)) : '');
  push('net_weight', 'number_decimal', Number(product.net_weight) > 0 ? String(Number(product.net_weight)) : '');
  push('stone_weight', 'number_decimal', Number(product.stone_weight) > 0 ? String(Number(product.stone_weight)) : '');
  push('making_charge_note', 'single_line_text_field', Number(product.making_charge) > 0 ? 'Making charge included' : 'No making charge');
  push('hallmark', 'single_line_text_field', product.hallmark);
  return metafields;
}

export type CreateMediaInput = {
  alt?: string;
  id?: string;
  originalSource?: string;
};

// FileSetInput forbids combining id with originalSource: known media updates in
// place via id, new media is created via originalSource. Rows with a gid (the
// file already exists on Shopify from fileCreate) attach by id — synced rows
// update in place, and pending rows attach the already-uploaded file without
// re-upload. Null-gid rows (legacy) point Shopify at the stored src.
// `originalSource` accepts URLs (external/staged/CDN) only — a gid is invalid.
export function buildMediaFiles(media: Array<{ src: string; alt?: string | null; shopifyMediaId?: string | null; syncStatus?: string | null }>): CreateMediaInput[] {
  return media.map((row) => {
    const alt = String(row.alt ?? '').trim().slice(0, 255);
    const altField = alt ? { alt } : {};
    if (row.shopifyMediaId) return { ...altField, id: row.shopifyMediaId };
    return { ...altField, originalSource: row.src };
  });
}

// S2.12: after a stale-media error, recreate rows whose id is gone; keep healthy ids for in-place updates.
export function buildRecoveryFiles(mediaRows: Array<{ src: string; alt: string | null; shopify_media_id: string | null; sync_status: string | null }>, staleIds: string[]): CreateMediaInput[] {
  const staleKeys = new Set(staleIds.map((id) => mediaIdKey(id) ?? id));
  return buildMediaFiles(
    mediaRows.map((row) => ({
      src: row.src,
      alt: row.alt,
      shopifyMediaId: row.shopify_media_id && staleKeys.has(mediaIdKey(row.shopify_media_id) ?? '') ? null : row.shopify_media_id,
      syncStatus: row.sync_status,
    })),
  );
}

export type SeoInput = { title?: string; description?: string };

// S2.4 fallback rule: title -> name, description -> first 160 chars, hard limits 70/320.
export function buildSeoInput(product: Record<string, any>): SeoInput {
  const title = String(product.seo_title ?? '').trim() || String(product.name ?? '').trim();
  const description = String(product.seo_description ?? '').trim() || String(product.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return {
    ...(title.slice(0, 70) ? { title: title.slice(0, 70) } : {}),
    ...(description.slice(0, 320) ? { description: description.slice(0, 320) } : {}),
  };
}

export function buildProductSetInput(product: Record<string, any>, price: number, variantId: string | null, shopifyCollectionIds: string[] = [], files: CreateMediaInput[] = [], seo: SeoInput = buildSeoInput(product)) {
  const sku = String(product.sku ?? '').trim();
  const variant: Record<string, unknown> = {
    ...(variantId ? { id: variantId } : {}),
    optionValues: [{ optionName: 'Title', name: 'Default Title' }],
    sku,
    price: price.toFixed(2),
    ...(product.barcode ? { barcode: String(product.barcode) } : {}),
    ...(Number(product.compare_at_price) > 0 ? { compareAtPrice: Number(product.compare_at_price).toFixed(2) } : {}),
  };
  const handle = String(product.handle ?? '').trim();
  const input: Record<string, unknown> = {
    title: product.name,
    status: product.status === 'Active' ? 'ACTIVE' : 'DRAFT',
    productType: String(product.product_type || product.category || 'Silver'),
    vendor: String(product.vendor || 'Opal Line'),
    tags: normalizeTags(product.tags),
    productOptions: [{ name: 'Title', values: [{ name: 'Default Title' }] }],
    variants: [variant],
  };
  if (handle) input.handle = handle;
  if (shopifyCollectionIds.length) input.collections = shopifyCollectionIds;
  // S2.12 P8: an empty files list is replace semantics — clears ALL remote media when the ERP gallery is emptied.
  input.files = files;
  if (seo.title || seo.description) input.seo = seo;
  const descriptionHtml = buildDescriptionHtml(product);
  if (descriptionHtml) input.descriptionHtml = descriptionHtml;
  return input;
}

// The Shopify product id must pass via the separate `identifier` parameter — never as a ProductSetInput field.
export function buildProductSetVariables(
  input: Record<string, unknown>,
  key: string,
  shopifyProductId: string | null,
): Record<string, unknown> {
  const variables: Record<string, unknown> = { input, key };
  if (shopifyProductId) variables.identifier = { id: shopifyProductId };
  return variables;
}

// S2.12 stale media id helpers. Shopify reports missing files as
// `Media ids [<numeric>] do not exist` — ids are the numeric postfixes of the gids stored on product_media.
export function mediaIdKey(id: string | null | undefined): string | null {
  if (!id) return null;
  const match = /(\d+)\s*$/.exec(String(id).trim().replace(/[\[\],]/g, ''));
  return match?.[1] ?? null;
}

export function parseStaleMediaIds(message: string): string[] {
  const match = /Media ids?\s*\[([^\]]*)\]\s*do(?:es)? not exist/i.exec(message);
  return (match?.[1] ?? '').split(',').map((raw) => raw.trim()).filter(Boolean);
}

// Untracked variants always report inventoryQuantity as 0, so without this they
// would look perpetually out of sync and churn inventory pushes on every sync.
export function isInventoryInSync(match: SkuMatch | null | undefined, targetQty: number): boolean {
  return !match || match.inventoryTracked === false || (match.inventoryQuantity ?? null) === targetQty;
}

// S2.12: number_decimal metafields round-trip through Shopify's decimal
// formatting ("20" is returned as "20.0"), so the fast-path comparison for that
// type must be numeric — otherwise a fully-synced product never hits the no-op
// gate and churns a product_set log on every sync.
export function metafieldsInSync(desired: ReadonlyArray<Record<string, unknown>>, existing: ReadonlyMap<string, string>): boolean {
  return desired.every((mf) => {
    const value = mf.value === null || mf.value === undefined ? '' : String(mf.value).trim();
    const remote = existing.get(String(mf.key));
    if (remote === value) return true;
    if (mf.type === 'number_decimal') {
      const localNum = Number(value);
      const remoteNum = Number(remote);
      return Number.isFinite(localNum) && Number.isFinite(remoteNum) && localNum === remoteNum;
    }
    return false;
  });
}

async function insertLog(input: LogInput) {
  if (!pool) return;
  await pool.query(
    `insert into sync_logs (sync_type, entity_id, entity_name, shopify_id, status, error_message, attempts, synced_at, direction, operation, shopify_product_id, shopify_variant_id, shopify_inventory_item_id, started_at, completed_at)
     values ($1,$2,$3,$4,$5,$6,$7,now(),$8,$9,$10,$11,$12,$13,$14)`,
    [
      input.type,
      input.entityId ?? null,
      input.name,
      input.shopifyId ?? null,
      input.status,
      input.error ?? null,
      input.attempts ?? (input.status === 'Failed' ? 1 : 0),
      input.direction ?? null,
      input.operation ?? null,
      input.shopifyProductId ?? null,
      input.shopifyVariantId ?? null,
      input.shopifyInventoryItemId ?? null,
      input.startedAt ?? null,
      input.completedAt ?? null,
    ],
  );
}

async function insertFlag(input: { productId?: string | null; productSku?: string | null; direction: string; category: string; severity?: string; shopifyValue?: string | null; ourValue?: string | null; remarks?: string }) {
  if (!pool) return;
  await pool.query(
    `insert into shopify_sync_flags (product_id, product_sku, direction, category, severity, shopify_value, our_value, remarks)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [input.productId ?? null, input.productSku ?? null, input.direction, input.category, input.severity ?? 'Warning', input.shopifyValue ?? null, input.ourValue ?? null, input.remarks ?? null],
  );
}

function shopifyConfig(): ShopifyConfig | null {
  if (!env.SHOPIFY_STORE_DOMAIN || !env.SHOPIFY_ADMIN_ACCESS_TOKEN) return null;
  return {
    storeDomain: env.SHOPIFY_STORE_DOMAIN,
    accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN,
    apiVersion: env.SHOPIFY_API_VERSION,
    ...(env.SHOPIFY_LOCATION_ID ? { locationId: env.SHOPIFY_LOCATION_ID } : {}),
    ...(env.SHOPIFY_REQUEST_TIMEOUT_MS ? { timeoutMs: env.SHOPIFY_REQUEST_TIMEOUT_MS } : {}),
  };
}

function clientOrThrow() {
  const config = shopifyConfig();
  if (!config) throw new HttpError(503, 'Shopify is not configured. Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN.');
  return createShopifyClient(config);
}

async function resolveShopifyLocation(client: ReturnType<typeof createShopifyClient>) {
  if (env.SHOPIFY_LOCATION_ID) return env.SHOPIFY_LOCATION_ID;
  const data = await client.query<{ locations: { edges: { node: { id: string; name: string } }[] } }>(locationsQuery);
  return data.locations.edges[0]?.node.id ?? null;
}

protectedRouter.get('/api/shopify/status', authenticate, requireScope('sync.shopify.view'), async (_req, res) => {
  const config = shopifyConfig();
  if (!config) return res.json({ success: true, data: { configured: false, connected: false, message: 'Shopify credentials are not configured' } });
  try {
    const data = await createShopifyClient(config).query<{ shop: { name: string; myshopifyDomain: string } }>(shopQuery);
    return res.json({ success: true, data: { configured: true, connected: true, storeName: data.shop.name, storeDomain: data.shop.myshopifyDomain, apiVersion: config.apiVersion } });
  } catch (error) {
    return res.json({ success: true, data: { configured: true, connected: false, message: error instanceof Error ? error.message : 'Shopify connection failed' } });
  }
});

protectedRouter.post('/api/shopify/sync/:scope', authenticate, requireScope('sync.shopify.execute'), async (req: AuthenticatedRequest, res, next) => {
  const rawScope = req.params.scope;
  const scope = typeof rawScope === 'string' ? rawScope.toLowerCase() : '';
  if (!scopeSchema.has(scope)) return res.status(400).json({ success: false, message: 'Invalid sync scope' });
  try {
    const client = clientOrThrow();
    const productSkus = Array.isArray(req.body?.productSkus) ? req.body.productSkus.filter((sku: unknown): sku is string => typeof sku === 'string') : undefined;
    const result = scope === 'collections' ? await syncCollections(client) : scope === 'products' ? await syncProducts(client, productSkus) : scope === 'inventory' ? await syncInventory(client) : scope === 'orders' ? await syncOrders(client) : scope === 'customers' ? await syncCustomers(client) : await syncEverything(client);
    return res.json({ success: true, data: result });
  } catch (error) { return next(error); }
});

protectedRouter.post('/api/shopify/sync/product/:id', authenticate, requireScope('sync.shopify.execute'), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    const product = (await pool.query('select * from products where id = $1', [req.params.id])).rows[0];
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    if (Number(product.net_weight) <= 0) return res.status(400).json({ success: false, message: `Cannot sync ${product.name}: Net Weight must be greater than 0` });
    return res.json({ success: true, data: await pushLocalProduct(clientOrThrow(), product) });
  } catch (error) { return next(error); }
});

protectedRouter.get('/api/shopify/reconcile', authenticate, requireScope('sync.shopify.view'), async (_req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    return res.json({ success: true, data: await reconcileProducts(clientOrThrow()) });
  } catch (error) { return next(error); }
});

protectedRouter.get('/api/shopify/logs', authenticate, requireScope('sync.shopify.view'), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const type = typeof req.query.type === 'string' ? req.query.type : '';
    const status = typeof req.query.status === 'string' ? req.query.status : '';
    const params: unknown[] = [limit];
    let where = '';
    if (type) { where += ` and sync_type = $${params.length + 1}`; params.push(type); }
    if (status) { where += ` and status = $${params.length + 1}`; params.push(status); }
    const { rows } = await pool.query(`select * from sync_logs where 1=1 ${where} order by created_at desc limit $1`, params);
    return res.json({ success: true, data: rows });
  } catch (error) { return next(error); }
});

protectedRouter.get('/api/shopify/flags', authenticate, requireScope('sync.shopify.view'), async (_req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    const { rows } = await pool.query('select * from shopify_sync_flags order by created_at desc limit 200');
    return res.json({ success: true, data: rows });
  } catch (error) { return next(error); }
});

protectedRouter.post('/api/shopify/flags/:id/resolve', authenticate, requireScope('sync.shopify.execute'), async (req, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    await pool.query("update shopify_sync_flags set status = 'Resolved', resolved_at = now() where id = $1", [req.params.id]);
    return res.json({ success: true });
  } catch (error) { return next(error); }
});

function contentFingerprint(input: Record<string, unknown>): string {
  return createHash('sha1').update(JSON.stringify(input)).digest('hex').slice(0, 12);
}

async function getShopifyCollectionIds(db: { query: (text: string, params?: unknown[]) => Promise<{ rows: { shopify_collection_id: string | null }[] }> }, productId: string): Promise<string[]> {
  const { rows } = await db.query(
    `select c.shopify_collection_id
       from product_collection_items pci
       join product_collections c on c.id = pci.collection_id
      where pci.product_id = $1 and c.shopify_collection_id is not null`,
    [productId],
  );
  return rows.map((row) => row.shopify_collection_id as string);
}

async function pushLocalProduct(client: ReturnType<typeof createShopifyClient>, product: PriceComponents & Record<string, any>, context: { skuMap?: Map<string, SkuMatch>; silverRate?: number; locationId?: string | null; collectionIds?: Map<string, string[]> } = {}) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const sku = String(product.sku ?? '').trim();
  if (!sku) throw new ShopifyApiError(`Cannot sync ${product.name}: SKU is required`);
  if (Number(product.net_weight || 0) <= 0) throw new ShopifyApiError(`Cannot sync ${product.name}: Net Weight must be greater than 0`);
  const silverRate = context.silverRate ?? (await getSilverRate());
  const price = calculateFinalPrice(product, silverRate);
  if (price <= 0) throw new ShopifyApiError(`Cannot sync ${product.name}: calculated price must be greater than 0`);
  const skuMap = context.skuMap ?? buildSkuMap(await fetchAllShopifyProducts(client));
  const existing = skuMap.get(sku.toLowerCase());

  let productId = (product.shopify_product_id as string | null) || existing?.productId || null;
  let variantId = (product.shopify_variant_id as string | null) || existing?.variantId || null;
  let inventoryItemId = (product.shopify_inventory_item_id as string | null) || existing?.inventoryItemId || null;

  const locationId = context.locationId !== undefined ? context.locationId : await resolveShopifyLocation(client);
  const targetStatus = product.status === 'Active' ? 'ACTIVE' : 'DRAFT';
  const targetQty = Math.max(Number(product.stock_qty || 0), 0);
  const shopifyCollectionIds = context.collectionIds?.get(String(product.id)) ?? (await getShopifyCollectionIds(pool, String(product.id)));
  const erpHandle = String(product.handle ?? '').trim();
  const erpTags = normalizeTags(product.tags);
  const erpDescriptionHtml = buildDescriptionHtml(product);
  const desiredMetafields = existing ? buildJewelleryMetafields(product, existing.variantId) : [];

  const mediaResult = await pool.query(
    `select id, src, alt, position, shopify_media_id, sync_status from product_media where product_id = $1 order by position`,
    [product.id],
  );
  const mediaRows = mediaResult.rows as Array<{ id: string; src: string; alt: string | null; position: number; shopify_media_id: string | null; sync_status: string }>;
  const mediaFiles = buildMediaFiles(mediaRows.map((row) => ({ src: row.src, alt: row.alt, shopifyMediaId: row.shopify_media_id, syncStatus: row.sync_status })));
  const seo = buildSeoInput(product);
  const mediaInSync =
    !!existing &&
    mediaRows.length === existing.media.length &&
    mediaRows.every((row, index) => {
      const remote = existing.media[index];
      return remote !== undefined && remote.id === row.shopify_media_id && row.sync_status === 'synced';
    });
  const seoInSync = !!existing && (existing.seo?.title ?? null) === (seo.title ?? null) && (existing.seo?.description ?? null) === (seo.description ?? null);

  // No-op fast path: the Shopify side already matches the ERP state. Persist any
  // missing mapping IDs so persistent sync works, without writing to Shopify.
  if (
    existing &&
    Math.abs(existing.price - price) <= 0.01 &&
    existing.productTitle === String(product.name) &&
    existing.status === targetStatus &&
    isInventoryInSync(existing, targetQty) &&
    existing.vendor === String(product.vendor || 'Opal Line') &&
    existing.productType === String(product.product_type || product.category || 'Silver') &&
    (!erpHandle || existing.handle === erpHandle) &&
    setsEqual(existing.tags, erpTags) &&
    (erpDescriptionHtml ? existing.descriptionHtml === erpDescriptionHtml : true) &&
    (product.barcode ? (existing.barcode ?? null) === String(product.barcode) : true) &&
    (Number(product.compare_at_price) > 0 ? Number(existing.compareAtPrice) === Number(product.compare_at_price) : true) &&
    (shopifyCollectionIds.length ? setsEqual(existing.collectionIds, shopifyCollectionIds) : true) &&
    metafieldsInSync(desiredMetafields, existing.jewelleryMetafields) &&
    mediaInSync &&
    seoInSync &&
    productId &&
    variantId
  ) {
    await pool.query(
      `update products set shopify_product_id = $1, shopify_variant_id = $2, shopify_inventory_item_id = $3,
         shopify_location_id = coalesce(shopify_location_id, $4), shopify_sync_status = 'Synced', shopify_last_sync = now()
       where id = $5`,
      [existing.productId, existing.variantId, existing.inventoryItemId, locationId, product.id],
    );
    return { productId: existing.productId, variantId: existing.variantId, inventoryItemId: existing.inventoryItemId, locationId, price, sku, priceChanged: false, inventoryChanged: false };
  }

  if (productId && !variantId) {
    const inventory = await client.query<{ product: { variants: { edges: { node: { id: string } }[] } } | null }>(productInventoryQuery, { id: productId });
    variantId = inventory.product?.variants.edges[0]?.node.id ?? null;
  }
  if (productId && !variantId) throw new ShopifyApiError(`Cannot sync ${product.name}: Shopify product has no variant`);

  const applySet = async (id: string | null, files: CreateMediaInput[] = mediaFiles) => {
    const input = buildProductSetInput(product, price, id ? variantId : null, shopifyCollectionIds, files, seo);
    const key = `opalline:${product.id}:${id ?? 'new'}:${price.toFixed(2)}:${contentFingerprint(input)}`;
    const result = await client.query<ShopifyProductSetResponse>(productSetMutation, buildProductSetVariables(input, key, id));
    const errors = result.productSet.userErrors;
    if (errors.length) throw new ShopifyApiError(errors.map((error) => error.message).join('; '));
    if (!result.productSet.product) throw new ShopifyApiError('Shopify productSet returned no product');
    return result.productSet.product;
  };

  const failMediaSync = async (message: string) => {
    if (!pool) return;
    await pool.query(
      `update product_media set sync_status = 'failed' where product_id = $1 and sync_status = 'pending'`,
      [product.id],
    );
    await insertLog({ type: 'Media', name: product.name, status: 'Failed', error: message, direction: 'export', operation: 'set:media', entityId: product.id });
  };

  let createdProduct: Awaited<ReturnType<typeof applySet>>;
  try {
    try {
      createdProduct = productId ? await applySet(productId) : await applySet(null);
    } catch (error) {
      if (!(error instanceof ShopifyApiError) || !/Product does not exist|Variant does not exist/i.test(error.message)) throw error;
      // Stored Shopify reference is stale. Relink by SKU when possible, otherwise recreate.
      if (existing) {
        productId = existing.productId;
        variantId = existing.variantId;
        inventoryItemId = existing.inventoryItemId;
        createdProduct = await applySet(productId);
      } else {
        productId = null;
        variantId = null;
        createdProduct = await applySet(null);
      }
    }
  } catch (error) {
    if (mediaRows.length) {
      const staleIds = error instanceof ShopifyApiError ? parseStaleMediaIds(error.message) : [];
      if (!staleIds.length || !productId) {
        await failMediaSync(error instanceof Error ? error.message : 'Media sync failed');
        throw error;
      }
      // S2.12 stale remote media ids self-heal: rows whose stored id is gone are
      // recreated from ERP source, healthy rows keep their id; one retry persists new ids.
      const recoveryFiles = buildRecoveryFiles(mediaRows, staleIds);
      try {
        createdProduct = await applySet(productId, recoveryFiles);
        await insertLog({ type: 'Media', name: product.name, status: 'Synced', error: `Recovered stale media ids [${staleIds.join(', ')}]`, direction: 'export', operation: 'media_recovered', entityId: product.id });
      } catch (recoveryError) {
        await failMediaSync(recoveryError instanceof Error ? recoveryError.message : 'Media sync recovery failed');
        throw recoveryError;
      }
    } else {
      throw error;
    }
  }

  productId = createdProduct.id;
  const firstVariant = createdProduct.variants.edges[0]?.node;
  variantId = firstVariant?.id ?? variantId;
  inventoryItemId = firstVariant?.inventoryItem?.id ?? inventoryItemId;

  await pool.query(
    `update products set shopify_product_id = $1, shopify_variant_id = $2, shopify_inventory_item_id = $3,
       shopify_location_id = coalesce(shopify_location_id, $4), shopify_sync_status = 'Synced', shopify_last_sync = now()
     where id = $5`,
    [productId, variantId, inventoryItemId, locationId, product.id],
  );

  // Returned media edges map to local rows by position order (files were sent in the same order).
  // Fewer edges than sent = Shopify still processing async media: mark pending rows failed, S2.8 repairs.
  const returnedMedia = createdProduct.media?.edges ?? [];
  if (mediaRows.length) {
    if (returnedMedia.length >= mediaRows.length) {
      for (let i = 0; i < mediaRows.length; i++) {
        const local = mediaRows[i];
        const remote = returnedMedia[i]?.node;
        if (!local || !remote) continue;
        await pool.query(
          `update product_media set shopify_media_id = $1, sync_status = 'synced', synced_at = now() where id = $2`,
          [remote.id, local.id],
        );
      }
    } else {
      await pool.query(
        `update product_media set sync_status = 'failed' where product_id = $1 and sync_status = 'pending'`,
        [product.id],
      );
      await insertLog({
        type: 'Media',
        name: product.name,
        status: 'Failed',
        error: `Media sync returned ${returnedMedia.length} edge(s) for ${mediaRows.length} row(s)`,
        direction: 'export',
        operation: 'set:media',
        entityId: product.id,
      });
    }
  }

  if (variantId) {
    try {
      const metafields = buildJewelleryMetafields(product, variantId);
      if (metafields.length) {
        const mfResult = await client.query<{ metafieldsSet: { userErrors: { field: string[] | null; message: string }[] } }>(metafieldsSetMutation, { metafields });
        const mfErrors = mfResult.metafieldsSet.userErrors;
        if (mfErrors.length) {
          await insertLog({ type: 'Product', name: product.name, status: 'Failed', error: mfErrors.map((error) => error.message).join('; '), direction: 'export', operation: 'metafields_set', entityId: product.id, shopifyVariantId: variantId });
        }
      }
    } catch (error) {
      await insertLog({ type: 'Product', name: product.name, status: 'Failed', error: error instanceof Error ? error.message : 'Metafields sync failed', direction: 'export', operation: 'metafields_set', entityId: product.id, shopifyVariantId: variantId });
    }
  }

  // Option A: ERP owns inventory. Only push stock to Shopify when it differs,
  // so our own ledger writes don't churn the store, but external drift is corrected.
  let inventoryChanged = false;
  const previousQty = existing?.inventoryQuantity ?? null;
  if (inventoryItemId && locationId && existing?.inventoryTracked !== false) {
    const desired = Math.max(Number(product.stock_qty || 0), 0);
    if (previousQty === null || previousQty !== desired) {
      const invResult = await client.query<{ inventorySetQuantities: { userErrors: { field: string[] | null; message: string }[] } }>(inventoryQuantityMutation, { input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId, locationId, quantity: desired, changeFromQuantity: previousQty && previousQty > 0 ? previousQty : null }] }, key: `opalline:inv:${inventoryItemId}:${desired}` });
      const invErrors = invResult.inventorySetQuantities.userErrors;
      if (invErrors.length) {
        await insertLog({ type: 'Inventory', name: sku, status: 'Failed', error: invErrors.map((error) => error.message).join('; '), direction: 'export', operation: 'inventory_set', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
      } else {
        inventoryChanged = true;
      }
    }
  }

  if (inventoryItemId) {
    try {
      const skuResult = await client.query<{ inventoryItemUpdate: { userErrors: { field: string[] | null; message: string }[] } }>(inventoryItemSkuMutation, { id: inventoryItemId, input: { sku }, key: `opalline:sku:${inventoryItemId}:${sku}` });
      const skuErrors = skuResult.inventoryItemUpdate.userErrors;
      if (skuErrors.length) await insertLog({ type: 'Product', name: product.name, status: 'Failed', error: skuErrors.map((error) => error.message).join('; '), direction: 'export', operation: 'inventory_item_sku', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
    } catch (error) {
      await insertLog({ type: 'Product', name: product.name, status: 'Failed', error: error instanceof Error ? error.message : 'SKU update failed', direction: 'export', operation: 'inventory_item_sku', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
    }
  }

  await insertLog({ type: 'Product', name: product.name, status: 'Synced', direction: 'export', operation: 'product_set', entityId: product.id, shopifyProductId: productId, shopifyVariantId: variantId, shopifyInventoryItemId: inventoryItemId });
  const previousPrice = existing?.price ?? 0;
  const priceChanged = Math.abs(previousPrice - price) > 0.001;
  return { productId, variantId, inventoryItemId, locationId, price, sku, priceChanged, inventoryChanged };
}

export async function syncProducts(client: ReturnType<typeof createShopifyClient>, productSkus?: string[]) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const runStartedAt = new Date().toISOString();
  const silverRate = await getSilverRate();
  const shopifyProducts = await fetchAllShopifyProducts(client);
  const skuMap = buildSkuMap(shopifyProducts);
  let imported = 0;
  let updated = 0;

  // Discovery/import pass (Shopify -> ERP). Product metadata is copied only for
  // newly discovered records. Existing ERP records are linked by IDs but their
  // authoritative fields (name, price, stock) are NOT overwritten.
  for (const shopifyProduct of shopifyProducts) {
    const status = shopifyProduct.status === 'ACTIVE' ? 'Active' : shopifyProduct.status === 'ARCHIVED' ? 'Inactive' : 'Draft';
    const productVariants = shopifyProduct.variants.edges.map((edge) => edge.node);
    const variantIds = productVariants.filter((variant) => variant.sku?.trim()).map((variant) => variant.id);
    if (!variantIds.length) continue;
    // Batch the per-variant linkage lookup into ONE query per Shopify product
    // (linked by product id or any of its variant ids) instead of one per
    // variant. Rows are sorted with the same canonical-first comparator, so
    // filtering them per variant preserves the original ordering exactly.
    const linkedRows = (await pool.query(
      `select id, sku, shopify_product_id, shopify_variant_id from products
        where shopify_product_id = $1 or shopify_variant_id = any($2::text[])
        order by case when sku like 'SHOPIFY-%' then 1 else 0 end, created_at`,
      [shopifyProduct.id, variantIds],
    )).rows as Array<{ id: string; sku: string; shopify_product_id: string | null; shopify_variant_id: string | null }>;

    const unlinked: { variant: (typeof productVariants)[number]; sku: string }[] = [];
    for (const variant of productVariants) {
      if (!variant.sku?.trim()) continue;
      const sku = variant.sku.trim();
      const linked = linkedRows.filter((row) => row.shopify_product_id === shopifyProduct.id || row.shopify_variant_id === variant.id);
      const canonical = linked[0];
      if (canonical) {
        await pool.query(
          `update products set shopify_product_id = $1, shopify_variant_id = $2,
             shopify_inventory_item_id = coalesce(shopify_inventory_item_id, $3),
             shopify_sync_status = 'Synced', shopify_last_sync = now()
           where id = $4`,
          [shopifyProduct.id, variant.id, variant.inventoryItem?.id ?? null, canonical.id],
        );
        for (const duplicate of linked.slice(1)) {
          await pool.query("update products set status = 'Inactive', shopify_sync_status = 'Synced', shopify_last_sync = now() where id = $1", [duplicate.id]);
        }
        updated += 1;
        continue;
      }
      unlinked.push({ variant, sku });
    }

    if (unlinked.length) {
      // Batch the per-variant SKU fallback lookup into ONE query for all of the
      // product's unmatched variants (sku is unique, so first row per lower(sku)
      // preserves the original limit-1 semantics).
      const bySkuRows = (await pool.query('select id, lower(sku) as lsku from products where lower(sku) = any($1::text[])', [unlinked.map((u) => u.sku.toLowerCase())])).rows as Array<{ id: string; lsku: string }>;
      const bySkuId = new Map<string, string>();
      for (const row of bySkuRows) if (!bySkuId.has(row.lsku)) bySkuId.set(row.lsku, row.id);
      for (const { variant, sku } of unlinked) {
        const targetId = bySkuId.get(sku.toLowerCase());
        if (targetId) {
          await pool.query(
            `update products set shopify_product_id = $1, shopify_variant_id = $2,
               shopify_inventory_item_id = coalesce(shopify_inventory_item_id, $3),
               shopify_sync_status = 'Synced', shopify_last_sync = now()
             where id = $4`,
            [shopifyProduct.id, variant.id, variant.inventoryItem?.id ?? null, targetId],
          );
          updated += 1;
          continue;
        }
        const result = await pool.query(
          `insert into products (sku, name, category, status, stock_qty, shopify_product_id, shopify_variant_id, shopify_inventory_item_id, shopify_sync_status, shopify_last_sync)
           values ($1, $2, 'Silver', $3, 0, $4, $5, $6, 'Synced', now())
           on conflict (sku) do update set shopify_product_id = coalesce(products.shopify_product_id, excluded.shopify_product_id),
             shopify_variant_id = coalesce(products.shopify_variant_id, excluded.shopify_variant_id),
             shopify_inventory_item_id = coalesce(products.shopify_inventory_item_id, excluded.shopify_inventory_item_id),
             shopify_sync_status = 'Synced', shopify_last_sync = now()
           returning (xmax = 0) as inserted`,
          [sku, shopifyProduct.title, status, shopifyProduct.id, variant.id, variant.inventoryItem?.id ?? null],
        );
        if (result.rows[0]?.inserted) imported += 1;
        else updated += 1;
      }
    }
  }

  // Price/inventory push pass (ERP -> Shopify).
  const local = await pool.query('select * from products where status = $1', ['Active']);
  const localProducts = productSkus?.length ? local.rows.filter((row) => productSkus.includes(row.sku)) : local.rows;
  // Resolve the Shopify location once and batch every local product's collection
  // ids into a single query instead of resolving them per product in the loop.
  const locationId = await resolveShopifyLocation(client);
  const collectionIdRows = localProducts.length
    ? (await pool.query(
        `select pci.product_id, c.shopify_collection_id
           from product_collection_items pci
           join product_collections c on c.id = pci.collection_id
          where c.shopify_collection_id is not null and pci.product_id = any($1::uuid[])`,
        [localProducts.map((row) => row.id)],
      )).rows as Array<{ product_id: string; shopify_collection_id: string }>
    : [];
  const collectionIdsByProduct = new Map<string, string[]>();
  for (const row of collectionIdRows) {
    const ids = collectionIdsByProduct.get(row.product_id) ?? [];
    ids.push(row.shopify_collection_id);
    collectionIdsByProduct.set(row.product_id, ids);
  }
  let pushed = 0;
  let priceUpdated = 0;
  let inventoryUpdated = 0;
  const failures: { name: string; message: string }[] = [];
  for (const product of localProducts) {
    try {
      const outcome = await pushLocalProduct(client, product, { skuMap, silverRate, locationId, collectionIds: collectionIdsByProduct });
      pushed += 1;
      if (outcome.priceChanged) priceUpdated += 1;
      if (outcome.inventoryChanged) inventoryUpdated += 1;
    } catch (error) {
      failures.push({ name: product.name, message: error instanceof Error ? error.message : 'Product sync failed' });
      await pool.query("update products set shopify_sync_status = 'Failed', shopify_last_sync = now() where id = $1", [product.id]);
      await insertLog({ type: 'Product', name: product.name, status: 'Failed', error: error instanceof Error ? error.message : 'Product sync failed', direction: 'export', operation: 'product_set', entityId: product.id });
    }
  }
  await insertLog({ type: 'Product', name: 'Product reconciliation', status: 'Synced', direction: 'export', operation: 'reconcile_products', startedAt: runStartedAt, completedAt: new Date().toISOString() });
  return { source: 'Shopify', shopifyRecords: shopifyProducts.length, imported, updated, matched: skuMap.size, pushed, priceUpdated, inventoryUpdated, failures, localRecords: localProducts.length };
}

async function syncInventory(client: ReturnType<typeof createShopifyClient>) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const runStartedAt = new Date().toISOString();
  const shopifyProducts = await fetchAllShopifyProducts(client);
  const skuMap = buildSkuMap(shopifyProducts);
  const locationData = await client.query<{ locations: { edges: { node: { id: string; name: string } }[] } }>(locationsQuery);
  const locations = locationData.locations.edges.map((edge) => edge.node);
  const selectedLocation = env.SHOPIFY_LOCATION_ID
    ? locations.find((location) => location.id === env.SHOPIFY_LOCATION_ID)
    : locations[0];
  const local = await pool.query('select id, sku, name, stock_qty from products where status = $1', ['Active']);
  const records: { sku: string; name: string; ourStock: number; shopifyStock: number | null; difference: number | null }[] = [];
  let corrected = 0;
  let mismatches = 0;
  if (selectedLocation) {
    for (const product of local.rows) {
      const match = skuMap.get(String(product.sku).toLowerCase());
      if (!match) {
        records.push({ sku: product.sku, name: product.name, ourStock: Number(product.stock_qty), shopifyStock: null, difference: null });
        continue;
      }
      const shopifyStock = match.inventoryQuantity ?? null;
      const ourStock = Number(product.stock_qty);
      const tracked = match.inventoryTracked !== false;
      records.push({ sku: product.sku, name: product.name, ourStock, shopifyStock, difference: shopifyStock === null || !tracked ? null : ourStock - shopifyStock });
      if (shopifyStock === null || shopifyStock === ourStock || !match.inventoryItemId || !tracked) continue;
      const result = await client.query<{ inventorySetQuantities: { userErrors: { field: string[] | null; message: string }[] } }>(inventoryQuantityMutation, { input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId: match.inventoryItemId, locationId: selectedLocation.id, quantity: ourStock, changeFromQuantity: shopifyStock && shopifyStock > 0 ? shopifyStock : null }] }, key: `opalline:inv:${match.inventoryItemId}:${ourStock}` });
      const errors = result.inventorySetQuantities.userErrors;
      if (errors.length) {
        mismatches += 1;
        await insertLog({ type: 'Inventory', name: product.sku, status: 'Failed', error: errors.map((error) => error.message).join('; '), direction: 'export', operation: 'inventory_set', entityId: product.id, shopifyInventoryItemId: match.inventoryItemId });
      } else {
        corrected += 1;
        await insertFlag({ productId: product.id, productSku: product.sku, direction: 'import', category: 'inventory_mismatch', severity: 'Info', shopifyValue: String(shopifyStock), ourValue: String(ourStock), remarks: 'Shopify stock differed from ERP and was corrected to the ERP value.' });
      }
    }
  }
  await insertLog({ type: 'Inventory', name: 'Inventory reconciliation', status: 'Synced', direction: 'export', operation: 'reconcile_inventory', startedAt: runStartedAt, completedAt: new Date().toISOString() });
  return { source: 'Shopify', selectedLocation: selectedLocation ?? null, locations, shopifyRecords: shopifyProducts.length, corrected, mismatches, mismatchCount: mismatches, records: records.slice(0, 200) };
}

// Normalize a Shopify customer into the ERP: upsert the Shopify mirror row, then
// link to an existing ERP customer (by Shopify id, then email/mobile) or create a
// full ERP customer so Shopify customers are immediately invoicable.
type CustomerSyncInput = {
  shopifyCustomerId: string;
  name: string;
  email: string | null;
  mobile: string | null;
  totalOrders?: number;
  totalSpent?: number;
};

async function upsertShopifyCustomer(query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>, input: CustomerSyncInput, shopifyStatus = 'Active') {
  await query(
    `insert into shopify_customers (shopify_customer_id, name, mobile, email, total_orders, total_spent, synced_at)
     values ($1,$2,$3,$4,$5,$6,now())
     on conflict (shopify_customer_id) do update set name = excluded.name, mobile = excluded.mobile, email = excluded.email, total_orders = excluded.total_orders, total_spent = excluded.total_spent, synced_at = now()`,
    [input.shopifyCustomerId, input.name, input.mobile, input.email, input.totalOrders ?? 0, input.totalSpent ?? 0],
  );
  let target = (await query('select id from customers where shopify_customer_id = $1 limit 1', [input.shopifyCustomerId])).rows[0]?.id ?? null;
  let linked = false;
  let created = false;
  if (target) {
    linked = true;
  } else {
    const byIdentity = (await query("select id from customers where ($1 <> '' and lower(email) = lower($1)) or ($2 <> '' and mobile = $2) limit 1", [input.email ?? '', input.mobile ?? ''])).rows[0];
    if (byIdentity) {
      await query("update customers set shopify_customer_id = $1, shopify_status = $2, last_shopify_sync_at = now() where id = $3 and shopify_customer_id is null", [input.shopifyCustomerId, shopifyStatus, byIdentity.id]);
      target = byIdentity.id;
      linked = true;
    }
  }
  if (!target) {
    const result = await query(
      `insert into customers (name, mobile, email, shopify_customer_id, shopify_status, last_shopify_sync_at)
       values ($1,$2,$3,$4,$5,now()) returning id`,
      [input.name, input.mobile, input.email, input.shopifyCustomerId, shopifyStatus],
    );
    target = result.rows[0].id;
    created = true;
  }
  await query("update customers set shopify_status = $1, last_shopify_sync_at = now() where id = $2", [shopifyStatus, target]);
  return { target, linked, created };
}

async function syncCustomers(client: ReturnType<typeof createShopifyClient>) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const runStartedAt = new Date().toISOString();
  let customers: ShopifyCustomer[];
  try {
    customers = await fetchAllPages<ShopifyCustomer>((cursor) =>
      client.query<ShopifyCustomerResponse>(customerQuery, cursor ? { cursor } : undefined).then((data) => ({ pageInfo: data.customers.pageInfo, edges: data.customers.edges })),
    );
  } catch (error) {
    if (!isCustomerPiiError(error)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    await insertFlag({ direction: 'import', category: 'customer_pii_blocked', severity: 'Warning', remarks: `Customer sync blocked by store plan: ${message.slice(0, 300)}` });
    await insertLog({ type: 'Customer', name: 'Customer reconciliation', status: 'Flagged', error: message.slice(0, 300), direction: 'import', operation: 'reconcile_customers_blocked', startedAt: runStartedAt, completedAt: new Date().toISOString() });
    return { source: 'Shopify', shopifyRecords: 0, linked: 0, created: 0, blocked: true, reason: 'Customer PII is not approved on this store plan; only products, inventory and order (non-PII) syncs are available' };
  }
  let linked = 0;
  let created = 0;
  for (const customer of customers) {
    const outcome = await upsertShopifyCustomer((text, values) => pool!.query(text, values), {
      shopifyCustomerId: customer.id,
      name: customer.displayName || [customer.firstName, customer.lastName].filter(Boolean).join(' ') || 'Shopify Customer',
      email: customer.email,
      mobile: customer.phone,
      totalOrders: Number(customer.numberOfOrders),
      totalSpent: Number(customer.amountSpent.amount),
    });
    if (outcome.linked) linked += 1;
    if (outcome.created) created += 1;
  }
  await insertLog({ type: 'Customer', name: 'Customer reconciliation', status: 'Synced', direction: 'import', operation: 'reconcile_customers', startedAt: runStartedAt, completedAt: new Date().toISOString() });
  return { source: 'Shopify', shopifyRecords: customers.length, linked, created };
}

function isCustomerPiiError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not approved to access the Customer object|protected customer data/i.test(message);
}

async function fetchAllShopifyOrders(client: ReturnType<typeof createShopifyClient>) {
  try {
    const orders = await fetchAllPages<ShopifyOrder>((cursor) =>
      client.query<ShopifyOrderResponse>(orderQuery, cursor ? { cursor } : undefined).then((data) => ({ pageInfo: data.orders.pageInfo, edges: data.orders.edges })),
    );
    return { orders, customerAvailable: true };
  } catch (error) {
    if (!isCustomerPiiError(error)) throw error;
    await insertLog({ type: 'Order', name: 'Order import', status: 'Flagged', error: 'Customer PII not approved on this store plan; importing orders without customer details', direction: 'import', operation: 'orders_customer_blocked' });
    const orders = await fetchAllPages<ShopifyOrderNoCustomer>((cursor) =>
      client.query<{ orders: { pageInfo: PageInfo; edges: { node: ShopifyOrderNoCustomer }[] } }>(orderQueryNoCustomer, cursor ? { cursor } : undefined).then((data) => ({ pageInfo: data.orders.pageInfo, edges: data.orders.edges })),
    );
    return { orders: orders.map((order) => ({ ...order, customer: null })), customerAvailable: false };
  }
}

// Create an ERP Draft sales order from a Shopify order. Line items are matched
// by SKU against the active product master and priced by the ERP formula (never
// Shopify prices). Drafts do not touch stock; staff confirm and convert them.
type ShopifyOrderLine = { sku: string | null; quantity: number };
type ImportableShopifyOrder = {
  id: string;
  name: string;
  customer: { id: string; displayName: string; email: string | null } | null;
  lineItems: ShopifyOrderLine[];
};

async function importShopifyOrderAsDraft(order: ImportableShopifyOrder) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const already = (await pool.query('select id from sales_orders where shopify_order_id = $1 limit 1', [order.id])).rows[0];
  if (already) return { created: false, reason: 'already_exists' };
  let customerId: string;
  if (order.customer) {
    const customerOutcome = await upsertShopifyCustomer((text, values) => pool!.query(text, values), {
      shopifyCustomerId: order.customer.id,
      name: order.customer.displayName || order.customer.email || 'Shopify Customer',
      email: order.customer.email,
      mobile: null,
    });
    customerId = customerOutcome.target;
  } else {
    // A customer-less draft could never be converted (convert requires a real
    // customer); never fabricate a walk-in customer either. Skip + flag.
    await insertLog({ type: 'Order', name: order.name, status: 'Flagged', error: 'Customer details unavailable — draft not created; assign a customer and import this order manually', direction: 'import', operation: 'order_customer_unavailable', shopifyId: order.id });
    return { created: false, reason: 'customer_unavailable' };
  }
  const rate = await getSilverRate();
  const priced: { product: any; unitPrice: number; quantity: number; lineTotal: number }[] = [];
  const unmatched: string[] = [];
  // One batched SKU lookup for the whole order instead of one query per line.
  const skuToProduct = new Map<string, any>();
  const lineSkus = order.lineItems.map((line) => String(line.sku ?? '').trim()).filter((sku) => sku);
  if (lineSkus.length) {
    const products = (await pool.query('select * from products where lower(sku) = any($1::text[])', [lineSkus.map((sku) => sku.toLowerCase())])).rows;
    for (const product of products) {
      const key = String(product.sku).toLowerCase();
      if (!skuToProduct.has(key)) skuToProduct.set(key, product);
    }
  }
  for (const line of order.lineItems) {
    const sku = String(line.sku ?? '').trim();
    if (!sku) { unmatched.push('(no sku)'); continue; }
    const product = skuToProduct.get(sku.toLowerCase());
    if (!product || product.status !== 'Active') { unmatched.push(sku); continue; }
    const quantity = Math.max(1, Math.floor(Number(line.quantity) || 0));
    const unitPrice = calculateUnitPrice(product, rate);
    priced.push({ product, unitPrice, quantity, lineTotal: round2(unitPrice * quantity) });
  }
  if (!priced.length) {
    await insertLog({ type: 'Order', name: order.name, status: 'Flagged', error: `No line items matched active ERP products by SKU${unmatched.length ? ` (${unmatched.join(', ')})` : ''}`, direction: 'import', operation: 'order_unmatched', shopifyId: order.id });
    return { created: false, reason: 'no_matching_lines' };
  }
  const totals = computeTotals(priced.map((l) => ({ unitPrice: l.unitPrice, quantity: l.quantity, gstRate: l.product.gst_rate })), 0);

  // The draft order and all its line items are created atomically — a failure
  // inserting any item must roll the whole draft back, never leave a draft
  // order with zero or partial line items.
  const client = await pool.connect();
  let salesOrder: { id: string; order_number: string } | null = null;
  try {
    await client.query('begin');
    const orderResult = await client.query(
      `insert into sales_orders (customer_id, status, grand_total, subtotal, discount, gst_amount, round_off, silver_rate, notes, source, shopify_order_id, created_by)
       values ($1, 'Draft', $2, $3, $4, $5, $6, $7, $8, 'Shopify', $9, null) returning *`,
      [customerId, totals.grandTotal, totals.subtotal, totals.discount, totals.gstAmount, totals.roundOff, rate, `Imported from Shopify order ${order.name}`, order.id],
    );
    const created = orderResult.rows[0] as { id: string; order_number: string };
    salesOrder = created;
    for (const line of priced) {
      const p = line.product;
      await client.query(
        `insert into sales_order_items (order_id, product_id, sku, name, purity, gross_weight, net_weight, stone_weight, silver_rate, making_charge, stone_charge, other_charge, gst_rate, quantity, unit_price, line_total)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [created.id, p.id, p.sku, p.name, p.purity, p.gross_weight, p.net_weight, p.stone_weight, rate, p.making_charge, p.stone_charge, p.other_charge, p.gst_rate, line.quantity, line.unitPrice, line.lineTotal],
      );
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!salesOrder) throw new ShopifyApiError('Order draft insert returned no order row');
  if (unmatched.length) {
    await insertFlag({ direction: 'import', category: 'order_unmatched_items', severity: 'Warning', shopifyValue: unmatched.join(', '), remarks: `Shopify order ${order.name} had line items that did not match active ERP products by SKU.` });
    await insertLog({ type: 'Order', name: order.name, status: 'Flagged', error: `Draft created with ${priced.length} matched line(s); unmatched SKUs: ${unmatched.join(', ')}`, direction: 'import', operation: 'order_draft_partial', shopifyId: order.id });
  } else {
    await insertLog({ type: 'Order', name: order.name, status: 'Synced', direction: 'import', operation: 'order_draft_created', shopifyId: order.id });
  }
  return { created: true, orderNumber: salesOrder.order_number };
}

async function syncOrders(client: ReturnType<typeof createShopifyClient>) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const runStartedAt = new Date().toISOString();
  const { orders, customerAvailable } = await fetchAllShopifyOrders(client);
  let created = 0;
  let skipped = 0;
  for (const order of orders) {
    await pool.query(`insert into shopify_orders (shopify_order_id, order_number, customer_name, customer_email, order_date, amount, currency, payment_status, fulfillment_status, sync_status, synced_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Imported',now()) on conflict (shopify_order_id) do update set customer_name = excluded.customer_name, customer_email = excluded.customer_email, amount = excluded.amount, payment_status = excluded.payment_status, fulfillment_status = excluded.fulfillment_status, sync_status = excluded.sync_status, synced_at = now()`, [order.id, order.name, order.customer?.displayName ?? 'Shopify Customer', order.customer?.email ?? null, order.createdAt, Number(order.totalPriceSet.shopMoney.amount), order.totalPriceSet.shopMoney.currencyCode, order.displayFinancialStatus, order.displayFulfillmentStatus]);
    const outcome = await importShopifyOrderAsDraft({
      id: order.id,
      name: order.name,
      customer: order.customer,
      lineItems: order.lineItems.edges.map((edge) => edge.node),
    });
    if (outcome.created) created += 1;
    else skipped += 1;
  }
  await insertLog({ type: 'Order', name: 'Order import', status: 'Synced', direction: 'import', operation: 'import_orders', startedAt: runStartedAt, completedAt: new Date().toISOString() });
  return { source: 'Shopify', imported: orders.length, created, skipped, customerAvailable };
}

async function reconcileProducts(client: ReturnType<typeof createShopifyClient>) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const silverRate = await getSilverRate();
  const shopifyProducts = await fetchAllShopifyProducts(client);
  const skuMap = buildSkuMap(shopifyProducts);
  const local = (await pool.query('select id, sku, name, net_weight, making_charge, stone_charge, other_charge, gst_rate, stock_qty, status from products')).rows;
  const localWithSku = local.filter((row) => String(row.sku ?? '').trim());

  const matched: { sku: string; name: string; ourPrice: number; shopifyPrice: number; priceDiff: number }[] = [];
  const missingInShopify: { sku: string; name: string; ourPrice: number; stock: number }[] = [];
  const missingInBilling: { sku: string; title: string; price: number; inventoryQuantity: number | null }[] = [];
  const priceMismatch: { sku: string; name: string; ourPrice: number; shopifyPrice: number; diff: number }[] = [];
  const inventoryMismatch: { sku: string; name: string; ourStock: number; shopifyStock: number | null; difference: number | null }[] = [];
  const mediaMismatch: { sku: string; name: string; ourCount: number; shopifyCount: number }[] = [];
  const mediaExternalEdit: { sku: string; name: string; count: number }[] = [];

  const localBySku = new Map<string, { id: string; sku: string; name: string; net_weight: number; making_charge: number; stone_charge: number; other_charge: number; gst_rate: number; stock_qty: number; status: string }>();
  for (const row of localWithSku) localBySku.set(String(row.sku).toLowerCase(), row);

  const mediaCountRows = (await pool.query('select product_id, count(*)::int as count from product_media group by product_id')).rows as { product_id: string; count: number }[];
  const mediaCounts = new Map(mediaCountRows.map((r) => [r.product_id, r.count]));
  const mediaIdRows = (await pool.query('select product_id, array_agg(shopify_media_id order by position) as ids from product_media where shopify_media_id is not null group by product_id')).rows as { product_id: string; ids: string[] }[];
  const shopifyIdsByProduct = new Map(mediaIdRows.map((r) => [r.product_id, r.ids]));

  const { rowCount } = await pool.query(
    `update products p
     set image_url = (select src from product_media where product_id = p.id and position = 0)
     where image_url is distinct from (select src from product_media where product_id = p.id and position = 0)`,
  );
  const imageUrlRepairs = rowCount ?? 0;

  for (const [, match] of skuMap) {
    const row = localBySku.get(match.sku.toLowerCase());
    if (!row) {
      missingInBilling.push({ sku: match.sku, title: match.productTitle, price: match.price, inventoryQuantity: match.inventoryQuantity });
      continue;
    }
    const ourPrice = calculateFinalPrice(row, silverRate);
    const priceDiff = Math.round((Math.abs(ourPrice - match.price) + Number.EPSILON) * 100) / 100;
    matched.push({ sku: row.sku, name: row.name, ourPrice, shopifyPrice: match.price, priceDiff });
    if (priceDiff > 0.01) priceMismatch.push({ sku: row.sku, name: row.name, ourPrice, shopifyPrice: match.price, diff: Math.round((ourPrice - match.price) * 100) / 100 });
    const ourStock = Number(row.stock_qty);
    const shopifyStock = match.inventoryQuantity;
    if (shopifyStock !== null && match.inventoryTracked !== false && ourStock !== shopifyStock) inventoryMismatch.push({ sku: row.sku, name: row.name, ourStock, shopifyStock, difference: ourStock - shopifyStock });
    const ourMediaCount = mediaCounts.get(row.id) ?? 0;
    const shopifyMediaCount = match.media.length;
    if (ourMediaCount !== shopifyMediaCount) {
      mediaMismatch.push({ sku: row.sku, name: row.name, ourCount: ourMediaCount, shopifyCount: shopifyMediaCount });
      await insertFlag({ productId: row.id, productSku: row.sku, direction: 'erp_to_shopify', category: 'media', severity: 'Warning', shopifyValue: String(shopifyMediaCount), ourValue: String(ourMediaCount), remarks: `Media count differs from Shopify (ERP ${ourMediaCount} vs Shopify ${shopifyMediaCount}); ERP is authoritative and restores the image set on the next sync.` });
    } else if (ourMediaCount > 0) {
      const localIds = shopifyIdsByProduct.get(row.id) ?? [];
      const remoteIds = match.media.map((m) => m.id);
      if (localIds.length === ourMediaCount && remoteIds.length === ourMediaCount && (remoteIds.some((id) => !localIds.includes(id)) || localIds.some((id) => !remoteIds.includes(id)))) {
        mediaExternalEdit.push({ sku: row.sku, name: row.name, count: ourMediaCount });
        await insertFlag({ productId: row.id, productSku: row.sku, direction: 'shopify_to_erp', category: 'media', severity: 'Info', remarks: 'Media changed externally in Shopify (e.g. deleted); ERP is authoritative and restores the image set on the next sync.' });
      }
    }
  }

  for (const row of localWithSku) {
    if (row.status === 'Active' && !skuMap.has(String(row.sku).toLowerCase())) {
      missingInShopify.push({ sku: row.sku, name: row.name, ourPrice: calculateFinalPrice(row, silverRate), stock: Number(row.stock_qty) });
    }
  }

  return {
    ranAt: new Date().toISOString(),
    silverRate,
    summary: {
      localProducts: local.length,
      shopifyVariants: skuMap.size,
      matched: matched.length,
      missingInShopify: missingInShopify.length,
      missingInBilling: missingInBilling.length,
      priceMismatch: priceMismatch.length,
      inventoryMismatch: inventoryMismatch.length,
      mediaMismatch: mediaMismatch.length,
      mediaExternalEdit: mediaExternalEdit.length,
      imageUrlRepairs,
    },
    details: {
      matched: matched.slice(0, 200),
      missingInShopify: missingInShopify.slice(0, 200),
      missingInBilling: missingInBilling.slice(0, 200),
      priceMismatch: priceMismatch.slice(0, 200),
      inventoryMismatch: inventoryMismatch.slice(0, 200),
      mediaMismatch: mediaMismatch.slice(0, 200),
      mediaExternalEdit: mediaExternalEdit.slice(0, 200),
    },
  };
}

async function syncCollections(client: ReturnType<typeof createShopifyClient>) {
  if (!pool) throw new ShopifyApiError('DATABASE_URL is not configured');
  const runStartedAt = new Date().toISOString();
  const shopifyCollections = await fetchAllPages<ShopifyCollection>((cursor) =>
    client.query<ShopifyCollectionsResponse>(collectionsQuery, cursor ? { cursor } : undefined).then((data) => ({ pageInfo: data.collections.pageInfo, edges: data.collections.edges })),
  );
  const remoteByHandle = new Map(shopifyCollections.map((collection) => [collection.handle.toLowerCase(), collection]));
  const local = await pool.query('select id, name, handle, shopify_collection_id from product_collections order by name');
  let created = 0;
  let linked = 0;
  let skipped = 0;
  const failures: { name: string; message: string }[] = [];

  for (const row of local.rows) {
    const name = String(row.name);
    if (row.shopify_collection_id) {
      skipped += 1;
      continue;
    }
    const handle = String(row.handle ?? '').trim();
    const candidateHandle = handle || slugifyHandle(name);
    const existingRemote = remoteByHandle.get(candidateHandle.toLowerCase());
    if (existingRemote) {
      // Create-by-handle idempotency: reuse an existing remote collection with the
      // same handle instead of duplicating it on the Shopify side.
      await pool.query('update product_collections set shopify_collection_id = $1 where id = $2', [existingRemote.id, row.id]);
      linked += 1;
      continue;
    }
    try {
      const result = await client.query<{ collectionCreate: { collection: { id: string; handle: string; title: string } | null; userErrors: { field: string[] | null; message: string }[] } }>(collectionCreateMutation, { input: { title: name, handle: candidateHandle } });
      const errors = result.collectionCreate.userErrors;
      if (errors.length) throw new ShopifyApiError(errors.map((error) => error.message).join('; '));
      const collection = result.collectionCreate.collection;
      if (!collection) throw new ShopifyApiError('collectionCreate returned no collection');
      await pool.query('update product_collections set shopify_collection_id = $1 where id = $2', [collection.id, row.id]);
      created += 1;
    } catch (error) {
      failures.push({ name, message: error instanceof Error ? error.message : 'Collection sync failed' });
    }
  }

  await insertLog({ type: 'Collection', name: 'Collection reconciliation', status: failures.length ? 'Flagged' : 'Synced', error: failures.length ? `${failures.length} collection(s) failed` : null, direction: 'export', operation: 'reconcile_collections', startedAt: runStartedAt, completedAt: new Date().toISOString() });
  return { source: 'Shopify', shopifyRecords: shopifyCollections.length, localCollections: local.rows.length, created, linked, skipped, failures };
}

async function syncEverything(client: ReturnType<typeof createShopifyClient>) {
  return { collections: await syncCollections(client), products: await syncProducts(client), inventory: await syncInventory(client), customers: await syncCustomers(client), orders: await syncOrders(client) };
}

// Pure Shopify webhook HMAC verifier (raw body + signature + secret). Exported
// for tests. Fails closed: missing secret/header/body or a mismatched signature
// all return false.
export function verifyShopifyWebhookSignature(rawBody: Buffer | undefined, hmac: string | undefined, secret: string | undefined): boolean {
  if (!secret || !hmac || !rawBody || !rawBody.length) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('base64');
  const actual = Buffer.from(hmac, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  return actual.length === expectedBuffer.length && timingSafeEqual(actual, expectedBuffer);
}

function verifyWebhook(req: Request) {
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  return verifyShopifyWebhookSignature(rawBody, req.header('x-shopify-hmac-sha256'), env.SHOPIFY_WEBHOOK_SECRET);
}

async function handleCustomerWebhook(topic: string, payload: Record<string, any>) {
  if (!pool) return;
  const shopifyCustomerId = payload.admin_graphql_api_id ?? (payload.id ? `gid://shopify/Customer/${payload.id}` : null);
  if (!shopifyCustomerId) {
    await insertLog({ type: 'Customer', name: payload.email || payload.phone || 'unknown', status: 'Flagged', error: 'Customer webhook without an id', direction: 'import', operation: 'customer_unlinked' });
    return;
  }
  const name = [payload.first_name, payload.last_name].filter(Boolean).join(' ') || payload.email || 'Shopify Customer';

  if (topic.endsWith('/delete') || Boolean(payload.deleted_at)) {
    await pool.query('delete from shopify_customers where shopify_customer_id = $1', [shopifyCustomerId]);
    const match = await pool.query('select id from customers where shopify_customer_id = $1 limit 1', [shopifyCustomerId]);
    if (match.rows[0]) {
      await pool.query("update customers set shopify_status = 'Inactive', last_shopify_sync_at = now() where id = $1", [match.rows[0].id]);
      await insertFlag({ direction: 'import', category: 'customer_deleted', severity: 'Info', remarks: `Customer deleted in Shopify (${name}).` });
    }
    await insertLog({ type: 'Customer', name, status: 'Synced', direction: 'import', operation: 'webhook_customer_delete', shopifyId: shopifyCustomerId });
    return;
  }

  const shopifyStatus = payload.archived ? 'Inactive' : 'Active';
  const outcome = await upsertShopifyCustomer((text, values) => pool!.query(text, values), {
    shopifyCustomerId,
    name,
    email: payload.email ?? null,
    mobile: payload.phone ?? null,
  }, shopifyStatus);
  await insertLog({ type: 'Customer', name, status: 'Synced', direction: 'import', operation: outcome.created ? 'webhook_customer_created' : 'webhook_customer_updated', shopifyId: shopifyCustomerId });
}

async function handleProductWebhook(topic: string, payload: Record<string, any>) {
  if (!pool) return;
  const productId = payload.admin_graphql_api_id ?? (payload.id ? `gid://shopify/Product/${payload.id}` : null);
  const variants: Record<string, any>[] = Array.isArray(payload.variants) ? payload.variants : [];
  const sku = String(variants[0]?.sku ?? '').trim() || null;
  const title = String(payload.title ?? 'Shopify product');

  if (topic.endsWith('/delete')) {
    const match = sku
      ? await pool.query('select id from products where lower(sku) = lower($1) limit 1', [sku])
      : await pool.query('select id from products where shopify_product_id = $1 limit 1', [productId]);
    if (match.rows[0]) {
      await pool.query("update products set shopify_sync_status = 'Not Synced' where id = $1", [match.rows[0].id]);
      await insertFlag({ productId: match.rows[0].id, productSku: sku, direction: 'import', category: 'product_deleted', severity: 'Warning', shopifyValue: productId, remarks: `Product deleted in Shopify (${title}).` });
    }
    await insertLog({ type: 'Product', name: sku ?? title, status: 'Flagged', error: 'Product deleted in Shopify', direction: 'import', operation: 'product_deleted', shopifyProductId: productId });
    return;
  }

  const shopifyPrice = Number(variants[0]?.price || 0);
  const match = sku
    ? await pool.query('select id, name from products where lower(sku) = lower($1) limit 1', [sku])
    : await pool.query('select id, name from products where shopify_product_id = $1 limit 1', [productId]);
  if (match.rows[0]) {
    const product = (await pool.query('select id, name, sku, net_weight, making_charge, stone_charge, other_charge, gst_rate from products where id = $1', [match.rows[0].id])).rows[0];
    const silverRate = await getSilverRate();
    const ourPrice = calculateFinalPrice(product, silverRate);
    const externalChange = Math.abs(ourPrice - shopifyPrice) > 0.01 || (product.name && title !== product.name);
    if (externalChange) {
      await insertFlag({ productId: product.id, productSku: product.sku, direction: 'import', category: 'external_edit', severity: 'Warning', shopifyValue: `price=${shopifyPrice}`, ourValue: `price=${ourPrice}`, remarks: `External edit detected in Shopify for ${title}. ERP is authoritative and will restore values on the next sync.` });
      await insertLog({ type: 'Product', name: product.name, status: 'Flagged', error: 'External product edit detected', direction: 'import', operation: 'external_edit', entityId: product.id, shopifyProductId: productId });
    } else {
      await insertLog({ type: 'Product', name: product.name, status: 'Synced', direction: 'import', operation: 'webhook_product', entityId: product.id, shopifyProductId: productId });
    }
  } else {
    await insertLog({ type: 'Product', name: sku ?? title, status: 'Flagged', error: 'Shopify product not found in ERP — review and link', direction: 'import', operation: 'unlinked_product', shopifyProductId: productId });
  }
}

async function handleInventoryWebhook(payload: Record<string, any>) {
  if (!pool) return;
  const inventoryItemId = payload.admin_graphql_api_id ?? (payload.inventory_item_id ? `gid://shopify/InventoryItem/${payload.inventory_item_id}` : null);
  const locationId = payload.location_id ? `gid://shopify/Location/${payload.location_id}` : (payload.admin_graphql_api_location_id ?? null);
  const shopifyQty = Number(payload.available ?? payload.new_quantity ?? 0);
  if (!inventoryItemId) {
    await insertLog({ type: 'Inventory', name: 'unknown', status: 'Flagged', error: 'Inventory webhook without an inventory item id', direction: 'import', operation: 'inventory_unlinked' });
    return;
  }
  const match = await pool.query('select id, sku, name, stock_qty, shopify_location_id from products where shopify_inventory_item_id = $1 limit 1', [inventoryItemId]);
  if (!match.rows[0]) {
    await insertLog({ type: 'Inventory', name: inventoryItemId, status: 'Flagged', error: 'Inventory change for unlinked inventory item', direction: 'import', operation: 'inventory_unlinked', shopifyInventoryItemId: inventoryItemId });
    return;
  }
  const product = match.rows[0];
  const ourQty = Number(product.stock_qty);
  if (shopifyQty === ourQty) {
    await insertLog({ type: 'Inventory', name: product.sku, status: 'Synced', direction: 'import', operation: 'inventory_webhook', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
    return;
  }
  // Option A: ERP is the source of truth for inventory. Restore the ERP value
  // and flag the external change instead of importing it.
  const location = locationId ?? product.shopify_location_id ?? env.SHOPIFY_LOCATION_ID ?? null;
  if (!location) {
    await insertFlag({ productId: product.id, productSku: product.sku, direction: 'import', category: 'inventory_mismatch', severity: 'Warning', shopifyValue: String(shopifyQty), ourValue: String(ourQty), remarks: 'External stock change detected; unable to restore without a location.' });
    await insertLog({ type: 'Inventory', name: product.sku, status: 'Flagged', error: 'External stock change detected; restore blocked (no location)', direction: 'import', operation: 'inventory_mismatch', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
    return;
  }
  try {
    const result = await clientOrThrow().query<{ inventorySetQuantities: { userErrors: { field: string[] | null; message: string }[] } }>(inventoryQuantityMutation, { input: { name: 'available', reason: 'correction', quantities: [{ inventoryItemId, locationId: location, quantity: ourQty, changeFromQuantity: shopifyQty }] }, key: `opalline:inv:${inventoryItemId}:${ourQty}` });
    const errors = result.inventorySetQuantities.userErrors;
    if (errors.length) {
      await insertFlag({ productId: product.id, productSku: product.sku, direction: 'import', category: 'inventory_mismatch', severity: 'Warning', shopifyValue: String(shopifyQty), ourValue: String(ourQty), remarks: `External stock change detected but restore failed: ${errors.map((error) => error.message).join('; ')}` });
      await insertLog({ type: 'Inventory', name: product.sku, status: 'Flagged', error: errors.map((error) => error.message).join('; '), direction: 'import', operation: 'inventory_mismatch', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
      return;
    }
    await insertFlag({ productId: product.id, productSku: product.sku, direction: 'import', category: 'inventory_mismatch', severity: 'Warning', shopifyValue: String(shopifyQty), ourValue: String(ourQty), remarks: 'External stock change detected and restored to the ERP value.' });
    await insertLog({ type: 'Inventory', name: product.sku, status: 'Flagged', error: 'External stock change detected and corrected to the ERP value', direction: 'import', operation: 'inventory_restored', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
  } catch (error) {
    await insertLog({ type: 'Inventory', name: product.sku, status: 'Failed', error: error instanceof Error ? error.message : 'Inventory restore failed', direction: 'import', operation: 'inventory_restore_failed', entityId: product.id, shopifyInventoryItemId: inventoryItemId });
  }
}

async function handleOrderWebhook(payload: Record<string, any>) {
  if (!pool) return;
  const orderId = payload.admin_graphql_api_id ?? (payload.id ? `gid://shopify/Order/${payload.id}` : null);
  if (!orderId) {
    await insertLog({ type: 'Order', name: String(payload.name ?? 'unknown'), status: 'Flagged', error: 'Order webhook without an id', direction: 'import', operation: 'order_unlinked', shopifyId: null });
    return;
  }
  const customer = payload.customer ?? null;
  const customerId = customer?.admin_graphql_api_id ?? (customer?.id ? `gid://shopify/Customer/${customer.id}` : null);
  await pool.query(`insert into shopify_orders (shopify_order_id, order_number, customer_name, customer_email, order_date, amount, currency, payment_status, fulfillment_status, sync_status, synced_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Imported',now()) on conflict (shopify_order_id) do update set customer_name = excluded.customer_name, customer_email = excluded.customer_email, amount = excluded.amount, payment_status = excluded.payment_status, fulfillment_status = excluded.fulfillment_status, sync_status = excluded.sync_status, synced_at = now()`, [orderId, String(payload.name ?? orderId), customer?.display_name ?? customer?.email ?? 'Shopify Customer', customer?.email ?? null, String(payload.created_at ?? new Date().toISOString()), Number(payload.total_price || 0), String(payload.currency ?? 'INR'), String(payload.financial_status ?? ''), String(payload.fulfillment_status ?? '')]);
  const outcome = await importShopifyOrderAsDraft({
    id: orderId,
    name: String(payload.name ?? orderId),
    customer: customerId
      ? { id: customerId, displayName: customer?.display_name ?? customer?.email ?? 'Shopify Customer', email: customer?.email ?? null }
      : null,
    lineItems: (Array.isArray(payload.line_items) ? payload.line_items : []).map((line: Record<string, any>) => ({ sku: line.sku ?? null, quantity: Number(line.quantity) || 0 })),
  });
  await insertLog({ type: 'Order', name: String(payload.name ?? orderId), status: outcome.created ? 'Synced' : 'Flagged', error: outcome.created ? null : `Draft not created (${outcome.reason})`, direction: 'import', operation: outcome.created ? 'webhook_order_draft_created' : 'webhook_order_skipped', shopifyId: orderId });
}

async function handleWebhook(req: Request, res: Response, next: (error?: unknown) => void) {
  if (!verifyWebhook(req)) return res.status(401).json({ success: false, message: 'Invalid Shopify webhook signature' });
  if (!pool) return next(new HttpError(503, 'DATABASE_URL is not configured'));
  try {
    const resource = typeof req.params.resource === 'string' ? req.params.resource : '';
    const event = typeof req.params.event === 'string' ? req.params.event : '';
    const topicParam = typeof req.params.topic === 'string' ? req.params.topic : '';
    const topic = resource && event ? `${resource}/${event}` : topicParam;
    const payload = req.body as Record<string, any>;

    if (topic.startsWith('customers/')) {
      await handleCustomerWebhook(topic, payload);
    } else if (topic.startsWith('products/')) {
      await handleProductWebhook(topic, payload);
    } else if (topic.startsWith('inventory_levels/')) {
      await handleInventoryWebhook(payload);
    } else if (topic.startsWith('orders/')) {
      await handleOrderWebhook(payload);
    } else {
      await insertLog({ type: 'Webhook', name: payload.name || payload.id || topic, status: 'Skipped', operation: 'unknown_topic' });
    }
    return res.status(200).json({ success: true });
  } catch (error) { return next(error); }
}

webhookRouter.post('/:resource/:event', handleWebhook);
webhookRouter.post('/:topic', handleWebhook);

export { protectedRouter as shopifyRouter, webhookRouter as shopifyWebhookRouter };
