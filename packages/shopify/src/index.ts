export type ShopifyConfig = {
  storeDomain: string;
  accessToken: string;
  apiVersion: string;
  locationId?: string;
  /** Per-request timeout in milliseconds (default 30_000). */
  timeoutMs?: number;
};

export type ShopifyGraphQLError = { message: string; extensions?: Record<string, unknown> };

export class ShopifyApiError extends Error {
  /** HTTP status when Shopify responded; undefined for network failures/timeouts. */
  public readonly status?: number;
  /** True when retrying (webhook replay or a later manual re-sync) may succeed. */
  public readonly retryable: boolean;
  /** Millisecond retry delay parsed from Retry-After, when the response included one. */
  public readonly retryAfterMs: number | null;

  constructor(
    message: string,
    public readonly details?: unknown,
    options: { status?: number; retryable?: boolean; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = 'ShopifyApiError';
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** True for statuses/errors where a later retry may succeed. */
function isRetryableStatus(status: number, graphQLErrorMessage?: string): boolean {
  if (status === 429 || status >= 500) return true;
  if (graphQLErrorMessage && /throttl/i.test(graphQLErrorMessage)) return true;
  return false;
}

/** Shopify retry-after header may be delta-seconds or an HTTP-date. */
function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function requestWithTimeout(url: string, init: RequestInit, timeoutMs: number, fetchImpl: FetchLike): Promise<{ status: number; headers: Headers; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ShopifyApiError(`Shopify request timed out after ${timeoutMs}ms`, undefined, { retryable: true });
    }
    throw new ShopifyApiError(`Failed to reach Shopify: ${error instanceof Error ? error.message : String(error)}`, undefined, { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

export function createShopifyClient(config: ShopifyConfig, fetchImpl: FetchLike = fetch) {
  const endpoint = `https://${config.storeDomain}/admin/api/${config.apiVersion}/graphql.json`;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function query<T>(document: string, variables?: Record<string, unknown>): Promise<T> {
    const response = await requestWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': config.accessToken,
      },
      body: JSON.stringify({ query: document, variables }),
    }, timeoutMs, fetchImpl);

    let body: { data?: T; errors?: ShopifyGraphQLError[] } | null = null;
    try {
      body = JSON.parse(response.text) as { data?: T; errors?: ShopifyGraphQLError[] };
    } catch {
      // Non-JSON body (proxy error page, empty body) — classify by HTTP status only.
    }

    if (response.status < 200 || response.status >= 300 || body?.errors?.length || !body?.data) {
      const graphQLErrorMessage = body?.errors?.map((error) => error.message).join('; ');
      throw new ShopifyApiError(graphQLErrorMessage || `Shopify API returned ${response.status}`, body?.errors, {
        status: response.status,
        retryable: isRetryableStatus(response.status, graphQLErrorMessage),
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
      });
    }
    return body.data;
  }

  return { query, endpoint, timeoutMs };
}

export type ShopifyClient = ReturnType<typeof createShopifyClient>;

// ---------------------------------------------------------------------------
// Shopify-hosted product media (2026-07): stagedUploadsCreate -> PUT -> fileCreate -> poll READY
//
// Uploads happen once at ERP upload time and persist the MediaImage gid + CDN
// URL on product_media. productSet later associates media by gid only, so the
// store never fetches bytes from the ERP host.
// ---------------------------------------------------------------------------

export type ShopifyUploadResult = {
  /** gid://shopify/MediaImage/... — persisted as product_media.shopify_media_id */
  shopifyMediaId: string;
  /** CDN URL served by Shopify (cdn.shopify.com) — persisted as product_media.src */
  src: string;
};

export type UploadProductImageInput = {
  buffer: Uint8Array;
  filename: string;
  mimeType: string;
  alt: string;
};

type StagedUploadsCreateResponse = {
  stagedUploadsCreate: {
    stagedTargets: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[];
    userErrors: { field: string[] | null; message: string }[];
  };
};

type FileCreateResponse = {
  fileCreate: {
    files: Array<{ id: string; fileStatus: string; image: { url: string } | null }>;
    userErrors: { field: string[] | null; message: string }[];
  };
};

type MediaStatusResponse = {
  node: { id: string; fileStatus: string; image: { url: string } | null } | null;
};

const stagedUploadsCreateMutation = `mutation StagedUploadsCreate($input: [StagedUploadInput!]!) {
  stagedUploadsCreate(input: $input) {
    stagedTargets { url resourceUrl parameters { name value } }
    userErrors { field message }
  }
}`;

const fileCreateMutation = `mutation FileCreate($files: [FileCreateInput!]!) {
  fileCreate(files: $files) {
    files {
      ... on MediaImage { id fileStatus image { url } }
    }
    userErrors { field message }
  }
}`;

const mediaStatusQuery = `query MediaStatus($id: ID!) {
  node(id: $id) {
    ... on MediaImage { id fileStatus image { url } }
  }
}`;

const MEDIA_STATUS_POLLS = 8;
const MEDIA_STATUS_INTERVAL_MS = 2500;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function uploadProductImage(client: ShopifyClient, input: UploadProductImageInput): Promise<ShopifyUploadResult> {
  const staged = await client.query<StagedUploadsCreateResponse>(stagedUploadsCreateMutation, {
    input: [{ resource: 'IMAGE', filename: input.filename, mimeType: input.mimeType, httpMethod: 'PUT' }],
  });
  const { stagedTargets, userErrors } = staged.stagedUploadsCreate;
  if (userErrors.length) throw new ShopifyApiError(userErrors.map((error) => error.message).join('; '), userErrors);
  const target = stagedTargets[0];
  if (!target) throw new ShopifyApiError('Shopify stagedUploadsCreate returned no stagedTarget');

  const headers: Record<string, string> = { 'Content-Type': input.mimeType };
  for (const parameter of target.parameters) headers[parameter.name] = parameter.value;

  // slice() returns a concrete Uint8Array<ArrayBuffer>, so .buffer is an
  // ArrayBuffer the DOM fetch BodyInit accepts without generic-array casts.
  const put = await requestWithTimeout(target.url, { method: 'PUT', headers, body: input.buffer.slice().buffer }, client.timeoutMs, fetch);
  if (put.status < 200 || put.status >= 300) {
    throw new ShopifyApiError(`Shopify staged upload PUT failed with HTTP ${put.status}`);
  }

  const created = await client.query<FileCreateResponse>(fileCreateMutation, {
    files: [{ originalSource: target.resourceUrl, alt: input.alt, contentType: 'IMAGE' }],
  });
  if (created.fileCreate.userErrors.length) {
    throw new ShopifyApiError(created.fileCreate.userErrors.map((error) => error.message).join('; '), created.fileCreate.userErrors);
  }
  const file = created.fileCreate.files[0];
  if (!file?.id) throw new ShopifyApiError('Shopify fileCreate returned no MediaImage id');
  if (file.fileStatus === 'FAILED') throw new ShopifyApiError('Shopify media processing failed (fileStatus FAILED)');
  if (file.fileStatus === 'READY' && file.image?.url) return { shopifyMediaId: file.id, src: file.image.url };

  // fileCreate returns async processing (UPLOADED/PROCESSING); poll until READY.
  for (let attempt = 0; attempt < MEDIA_STATUS_POLLS; attempt++) {
    await sleep(MEDIA_STATUS_INTERVAL_MS);
    const status = await client.query<MediaStatusResponse>(mediaStatusQuery, { id: file.id });
    const node = status.node;
    if (!node) throw new ShopifyApiError('Shopify media node disappeared while polling for READY');
    if (node.fileStatus === 'FAILED') throw new ShopifyApiError('Shopify media processing failed (fileStatus FAILED)');
    if (node.fileStatus === 'READY' && node.image?.url) return { shopifyMediaId: node.id, src: node.image.url };
  }
  throw new ShopifyApiError(`Shopify media did not reach READY within ${(MEDIA_STATUS_POLLS * MEDIA_STATUS_INTERVAL_MS) / 1000}s`);
}