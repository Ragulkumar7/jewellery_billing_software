import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BarcodeScanner } from './barcode-scanner';
import { ApiError } from '@/lib/api';
import type { Product } from '@/lib/types';

function product(overrides: Partial<Product> = {}): Product {
  return {
    id: 'p1',
    sku: 'SKU-1',
    name: 'Silver Ring',
    category: 'Silver',
    collection: null,
    purity: '92.5',
    gross_weight: 10,
    net_weight: 9,
    stone_weight: 0,
    making_charge: 100,
    stone_charge: 0,
    other_charge: 0,
    hallmark: null,
    gst_rate: 3,
    stock_qty: 5,
    min_stock_qty: 1,
    image_url: null,
    barcode: 'OPL000000001',
    reserved_qty: 0,
    sold_qty: 0,
    status: 'Active',
    description: '',
    seo_title: null,
    seo_description: null,
    compare_at_price: null,
    vendor: null,
    product_type: null,
    handle: null,
    tags: [],
    ...overrides,
  } as Product;
}

function submit(value: string) {
  const input = screen.getByLabelText('Scan barcode');
  fireEvent.change(input, { target: { value } });
  fireEvent.submit(input.closest('form') as HTMLFormElement);
}

describe('BarcodeScanner', () => {
  it('adds the product and clears the input on a successful scan', async () => {
    const onFound = vi.fn();
    const found = product();
    render(<BarcodeScanner onFound={onFound} lookup={vi.fn().mockResolvedValue(found)} />);

    submit('opl000000001');

    await waitFor(() => expect(onFound).toHaveBeenCalledWith(found));
    expect(screen.getByRole('status')).toHaveTextContent('SKU-1 — Silver Ring (OPL000000001)');
    expect(screen.getByLabelText('Scan barcode')).toHaveValue('');
  });

  it('reports an unmatched code without adding anything', async () => {
    const onFound = vi.fn();
    const lookup = vi.fn().mockRejectedValue(new ApiError(404, 'No product found for barcode NOPE'));
    render(<BarcodeScanner onFound={onFound} lookup={lookup} />);

    submit('NOPE');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('No product carries barcode NOPE'));
    expect(onFound).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Scan barcode')).toHaveValue('NOPE');
  });

  it('shows the server message when a code is rejected', async () => {
    const lookup = vi.fn().mockRejectedValue(new ApiError(400, 'Barcode may only contain letters and digits'));
    render(<BarcodeScanner onFound={vi.fn()} lookup={lookup} />);

    submit('bad code!');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('letters and digits'));
  });

  it('surfaces a lookup failure without clearing the input', async () => {
    const lookup = vi.fn().mockRejectedValue(new Error('network down'));
    render(<BarcodeScanner onFound={vi.fn()} lookup={lookup} />);

    submit('OPL000000001');

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('network down'));
    expect(screen.getByLabelText('Scan barcode')).toHaveValue('OPL000000001');
  });

  it('does not look up a blank scan', async () => {
    const lookup = vi.fn();
    const onFound = vi.fn();
    render(<BarcodeScanner onFound={onFound} lookup={lookup} />);

    fireEvent.submit(screen.getByLabelText('Scan barcode').closest('form') as HTMLFormElement);

    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(lookup).not.toHaveBeenCalled();
    expect(onFound).not.toHaveBeenCalled();
  });

  it('clears a stale result once the operator types again', async () => {
    const lookup = vi.fn().mockRejectedValue(new ApiError(404, 'No product found for barcode NOPE'));
    render(<BarcodeScanner onFound={vi.fn()} lookup={lookup} />);

    submit('NOPE');
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Scan barcode'), { target: { value: 'OPL000000002' } });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('disables the add button while the input is empty', () => {
    render(<BarcodeScanner onFound={vi.fn()} lookup={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  });
});
