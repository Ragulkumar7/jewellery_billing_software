import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import Products from './Products';
import { api, ApiError } from '@/lib/api';
import type { Product } from '@/lib/types';

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: vi.fn(),
}));

vi.mock('@/lib/silver-rate-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/silver-rate-context')>()),
  useSilverRate: () => ({
    currentRate: 80, rate: 80, previousRate: 80, status: 'ready', error: null,
    effectiveDate: null, effectiveTime: null, updatedAt: null,
    refreshRate: async () => {}, loading: false,
  }),
}));

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p1', sku: 'SKU-1', name: 'Silver Ring', category: 'Silver', collection: null,
    purity: '92.5', gross_weight: 10, net_weight: 9, stone_weight: 0,
    making_charge: 100, stone_charge: 0, other_charge: 0, hallmark: null, gst_rate: 3,
    stock_qty: 5, min_stock_qty: 1, image_url: null, thumb_url: null,
    barcode: 'OPL000000001', reserved_qty: 0, sold_qty: 0, status: 'Active',
    description: '', seo_title: null, seo_description: null, compare_at_price: null,
    vendor: null, product_type: null, handle: null, tags: [],
    shopify_sync_status: 'Not Synced', shopify_product_id: null, shopify_variant_id: null,
    shopify_last_sync: null, stock_updated_at: null,
    ...overrides,
  } as unknown as Product;
}

const RING = product();
const BANGLE = product({ id: 'p2', sku: 'SKU-2', name: 'Silver Bangle', barcode: 'OPL000000002' });
const BARE = product({ id: 'p3', sku: 'SKU-3', name: 'Uncoded Chain', barcode: null });

const originalPrint = window.print;
let printedAtCall: string[] = [];

beforeEach(() => {
  printedAtCall = [];
  window.print = vi.fn(() => {
    printedAtCall.push(document.getElementById('barcode-print-root')?.innerHTML ?? '');
  });
  vi.mocked(api).mockImplementation(async (path: string, options?: RequestInit) => {
    if (path === '/api/products') return [RING, BANGLE, BARE] as unknown as Product[];
    if (path.endsWith('/barcode/generate')) return { id: 'p3', sku: 'SKU-3', name: 'Uncoded Chain', barcode: 'OPL000000009' };
    if (path.includes('/movements')) return [] as unknown as never;
    if (path.includes('/collections')) return [] as unknown as never;
    throw new Error(`unexpected request ${String(options?.body ?? '')} ${path}`);
  });
});

afterEach(() => {
  act(() => { window.dispatchEvent(new Event('afterprint')); });
  document.body.className = '';
  document.getElementById('barcode-print-root')?.remove();
  window.print = originalPrint;
  vi.mocked(api).mockReset();
});

function printRootText() {
  return document.getElementById('barcode-print-root')?.textContent ?? '';
}

function rowFor(name: string) {
  return screen.getByText(name).closest('tr') as HTMLElement;
}

function clickIcon(row: HTMLElement, icon: string) {
  const button = row.querySelector(`.lucide-${icon}`)?.closest('button');
  if (!button) throw new Error(`no ${icon} button in the row`);
  act(() => { button.click(); });
}

async function openDetail(name: string) {
  render(<Products />);
  await screen.findByText(name);
  clickIcon(rowFor(name), 'eye');
}

describe('Products — barcode list', () => {
  it('shows each product stored barcode in the list', async () => {
    render(<Products />);
    await screen.findByText('SKU-1');
    expect(screen.getByRole('columnheader', { name: 'Barcode' })).toBeInTheDocument();
    expect(rowFor('Silver Ring').textContent).toContain('OPL000000001');
    expect(rowFor('Silver Bangle').textContent).toContain('OPL000000002');
  });

  it('marks a product without a barcode instead of printing an empty code', async () => {
    render(<Products />);
    await screen.findByText('SKU-1');
    const printButton = within(rowFor('Uncoded Chain')).getByTitle(/no barcode yet/);
    expect(printButton).toBeDisabled();
  });

  it('prints one label for a single product from its row action', async () => {
    render(<Products />);
    await screen.findByText('SKU-1');
    clickIcon(rowFor('Silver Bangle'), 'printer');

    expect(window.print).toHaveBeenCalledTimes(1);
    expect(printedAtCall[0]).toContain('SKU-2');
    expect(printedAtCall[0]).toContain('OPL000000002');
    expect(printedAtCall[0]).not.toContain('SKU-1');
  });

  it('offers a batch print for the filtered set and reports how many labels it will print', async () => {
    render(<Products />);
    await screen.findByText('SKU-1');
    const batch = screen.getByRole('button', { name: /Print Labels \(2\)/ });
    act(() => { batch.click(); });

    expect(window.print).toHaveBeenCalledTimes(1);
    const text = printRootText();
    expect(text).toContain('SKU-1');
    expect(text).toContain('SKU-2');
    expect(text).not.toContain('SKU-3');
  });

  it('narrows the batch print to the current search filter', async () => {
    render(<Products />);
    await screen.findByText('SKU-1');

    const search = screen.getByPlaceholderText('Search name, SKU...') as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setValue?.call(search, 'Bangle');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /Print Labels \(1\)/ })).toBeInTheDocument());

    act(() => { screen.getByRole('button', { name: /Print Labels/ }).click(); });
    expect(printRootText()).toContain('SKU-2');
    expect(printRootText()).not.toContain('SKU-1');
  });
});

describe('Products — barcode detail', () => {
  it('previews the label and prints it from the product detail', async () => {
    await openDetail('Silver Ring');
    await screen.findByText('Barcode label');
    expect(printRootText()).toBe('');

    const preview = document.querySelectorAll('[data-testid="barcode-svg"]').length;
    expect(preview).toBeGreaterThan(0);
    expect(screen.getByText('52mm Code 128 label. Printing outputs this label only, not the page around it.')).toBeInTheDocument();

    act(() => { screen.getByRole('button', { name: 'Print Label' }).click(); });
    expect(window.print).toHaveBeenCalledTimes(1);
    expect(printedAtCall[0]).toContain('OPL000000001');
    expect(printedAtCall[0]).not.toContain('Silver Rate');
  });

  it('disables printing until a barcode exists', async () => {
    await openDetail('Uncoded Chain');
    expect(screen.getByRole('button', { name: 'Print Label' })).toBeDisabled();
    expect(screen.getByText('No barcode assigned. Generate one to make this product printable.')).toBeInTheDocument();
  });

  it('generates a barcode for a product that has none, then allows printing', async () => {
    await openDetail('Uncoded Chain');
    act(() => { screen.getByRole('button', { name: 'Generate Barcode' }).click(); });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Print Label' })).toBeEnabled();
    });
    expect(api).toHaveBeenCalledWith('/api/products/p3/barcode/generate', { method: 'POST' });
    expect(screen.queryByRole('button', { name: 'Generate Barcode' })).not.toBeInTheDocument();

    act(() => { screen.getByRole('button', { name: 'Print Label' }).click(); });
    expect(printedAtCall[0]).toContain('OPL000000009');
  });

  it('surfaces a refusal to overwrite an already assigned code', async () => {
    vi.mocked(api).mockImplementation(async (path: string) => {
      if (path === '/api/products') return [BARE] as unknown as Product[];
      if (path.includes('/barcode/generate')) throw new ApiError(409, 'This product already has barcode OPL000000001.');
      if (path.includes('/movements')) return [] as unknown as never;
      if (path.includes('/collections')) return [] as unknown as never;
      throw new Error(`unexpected request ${path}`);
    });
    await openDetail('Uncoded Chain');

    act(() => { screen.getByRole('button', { name: 'Generate Barcode' }).click(); });

    await waitFor(() => {
      expect(screen.getByText('This product already has barcode OPL000000001.')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Print Label' })).toBeDisabled();
  });
});
