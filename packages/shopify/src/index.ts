export type ShopifyConfig = {
  storeDomain: string;
  accessToken: string;
  apiVersion: string;
  locationId?: string;
};

export type ShopifyGraphQLError = { message: string; extensions?: Record<string, unknown> };

export class ShopifyApiError extends Error {
  constructor(message: string, public readonly details?: unknown) {
    super(message);
    this.name = 'ShopifyApiError';
  }
}

export function createShopifyClient(config: ShopifyConfig) {
  const endpoint = `https://${config.storeDomain}/admin/api/${config.apiVersion}/graphql.json`;

  async function query<T>(document: string, variables?: Record<string, unknown>): Promise<T> {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': config.accessToken,
      },
      body: JSON.stringify({ query: document, variables }),
    });
    const body = await response.json() as { data?: T; errors?: ShopifyGraphQLError[] };
    if (!response.ok || body.errors?.length || !body.data) {
      throw new ShopifyApiError(body.errors?.map((error) => error.message).join('; ') || `Shopify API returned ${response.status}`, body.errors);
    }
    return body.data;
  }

  return { query, endpoint };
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
  const put = await fetch(target.url, { method: 'PUT', headers, body: input.buffer.slice().buffer });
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