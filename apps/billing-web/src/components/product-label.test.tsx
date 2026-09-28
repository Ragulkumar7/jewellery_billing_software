import '@testing-library/jest-dom/vitest';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProductLabel, type LabelData } from './product-label';

function label(overrides: Partial<LabelData> = {}): LabelData {
  return {
    sku: 'SKU-1',
    name: 'Silver Ring',
    purity: '92.5',
    net_weight: 9.4,
    barcode: 'OPL000000001',
    ...overrides,
  };
}

describe('ProductLabel', () => {
  it('renders a Code 128 barcode into the svg', () => {
    const { container } = render(<ProductLabel product={label()} />);
    const svg = screen.getByTestId('barcode-svg');
    expect(svg.tagName.toLowerCase()).toBe('svg');
    expect(container.querySelectorAll('rect').length).toBeGreaterThan(20);
  });

  it('shows the sku, name, purity and weight', () => {
    render(<ProductLabel product={label()} />);
    expect(screen.getByText('SKU-1')).toBeInTheDocument();
    expect(screen.getByText('Silver Ring')).toBeInTheDocument();
    expect(screen.getByText('92.5 · 9.4g')).toBeInTheDocument();
  });

  it('encodes the human-readable value inside the barcode', () => {
    render(<ProductLabel product={label()} />);
    expect(screen.getByTestId('barcode-svg').textContent).toContain('OPL000000001');
  });

  it('flags a product that has no barcode instead of drawing an empty code', () => {
    render(<ProductLabel product={label({ barcode: null })} />);
    expect(screen.getByText('No barcode')).toBeInTheDocument();
    expect(screen.queryByTestId('barcode-svg')).toBeNull();
  });

  it('renders a legacy manual code', () => {
    render(<ProductLabel product={label({ barcode: '100' })} />);
    expect(screen.getByTestId('barcode-svg').textContent).toContain('100');
  });

  it('shows an optional price', () => {
    render(<ProductLabel product={label()} price="₹12,345" />);
    expect(screen.getByText('₹12,345')).toBeInTheDocument();
  });
});
