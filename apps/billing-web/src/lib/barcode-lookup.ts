import { type Product } from './types';
import { api, ApiError } from './api';

export const GENERATED_BARCODE_PATTERN = /^OPL\d{9}$/;

export function isGeneratedBarcode(code: string | null | undefined): boolean {
  return !!code && GENERATED_BARCODE_PATTERN.test(code);
}

export function normalizeScannedCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export type ScanResolution =
  | { kind: 'found'; code: string; product: Product }
  | { kind: 'not-found'; code: string }
  | { kind: 'empty' }
  | { kind: 'invalid'; code: string; message: string }
  | { kind: 'error'; code: string; message: string };

export type BarcodeLookup = (code: string) => Promise<Product>;

export function lookupProductByBarcode(code: string): Promise<Product> {
  return api<Product>(`/api/products/barcode/${encodeURIComponent(code)}`);
}

export async function resolveScan(raw: string, lookup: BarcodeLookup = lookupProductByBarcode): Promise<ScanResolution> {
  const code = normalizeScannedCode(raw);
  if (!code) return { kind: 'empty' };
  try {
    return { kind: 'found', code, product: await lookup(code) };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { kind: 'not-found', code };
    if (error instanceof ApiError && error.status === 400) return { kind: 'invalid', code, message: error.message };
    return { kind: 'error', code, message: error instanceof Error ? error.message : 'Lookup failed' };
  }
}

export function describeScan(result: ScanResolution): string {
  switch (result.kind) {
    case 'empty': return '';
    case 'found': return `${result.product.sku} — ${result.product.name} (${result.code})`;
    case 'not-found': return `No product carries barcode ${result.code}`;
    case 'invalid': return result.message;
    case 'error': return `Lookup failed: ${result.message}`;
  }
}
