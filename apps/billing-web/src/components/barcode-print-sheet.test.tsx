import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { BarcodePrintSheet, useBarcodePrint, type PrintableLabel } from './barcode-print-sheet';
import type { LabelData } from './product-label';

function label(overrides: Partial<LabelData> = {}): LabelData {
  return { sku: 'SKU-1', name: 'Silver Ring', purity: '92.5', net_weight: 9.4, barcode: 'OPL000000001', ...overrides };
}

const originalPrint = window.print;
let printedAtCall: string[] = [];

// jsdom's `print` is an inert stub. Snapshotting the print root from inside it
// asserts the real requirement: the labels are already in the DOM at the exact
// moment the browser is asked to print, not one render later.
beforeEach(() => {
  printedAtCall = [];
  window.print = vi.fn(() => {
    printedAtCall.push(document.getElementById('barcode-print-root')?.innerHTML ?? '');
  });
});

afterEach(() => {
  act(() => { window.dispatchEvent(new Event('afterprint')); });
  document.body.className = '';
  document.getElementById('barcode-print-root')?.remove();
  window.print = originalPrint;
});

function Harness({ items }: { items: PrintableLabel[] }) {
  const { print, sheet } = useBarcodePrint();
  return (
    <div>
      <p>erp chrome</p>
      <button onClick={() => print(items)}>do print</button>
      {sheet}
    </div>
  );
}

function printRoot() {
  return document.getElementById('barcode-print-root');
}

describe('BarcodePrintSheet', () => {
  it('renders the label at the document body, outside the app tree', () => {
    const { container } = render(<BarcodePrintSheet items={[{ product: label() }]} />);
    const sheet = screen.getByTestId('barcode-print-sheet');
    expect(sheet.closest('#barcode-print-root')).toBe(printRoot());
    expect(container.contains(sheet)).toBe(false);
  });

  it('draws Code 128 bars and the human-readable value for each label', () => {
    const { container } = render(
      <BarcodePrintSheet items={[{ product: label() }, { product: label({ sku: 'SKU-2', barcode: 'OPL000000002' }) }]} />,
    );
    const printRootHtml = printRoot() as HTMLElement;
    expect(printRootHtml.querySelectorAll('[data-testid="barcode-svg"]').length).toBe(2);
    expect(printRootHtml.textContent).toContain('OPL000000001');
    expect(printRootHtml.textContent).toContain('OPL000000002');
    expect(printRootHtml.querySelectorAll('rect').length).toBeGreaterThan(40);
    expect(container.textContent).toBe('');
  });

  it('carries an optional price onto the label', () => {
    render(<BarcodePrintSheet items={[{ product: label(), price: '₹12,345' }]} />);
    expect(printRoot()?.textContent).toContain('₹12,345');
  });

  it('flags a label whose product has no barcode rather than printing an empty code', () => {
    render(<BarcodePrintSheet items={[{ product: label({ barcode: null }) }]} />);
    expect(printRoot()?.textContent).toContain('No barcode');
    expect(printRoot()?.querySelector('[data-testid="barcode-svg"]')).toBeNull();
  });
});

describe('useBarcodePrint', () => {
  it('asks the browser to print only after the labels are in the print root', () => {
    render(<Harness items={[{ product: label() }]} />);
    act(() => { screen.getByText('do print').click(); });

    expect(window.print).toHaveBeenCalledTimes(1);
    expect(printedAtCall[0]).toContain('OPL000000001');
    expect(printedAtCall[0]).not.toContain('erp chrome');
  });

  it('marks the body active for the duration of the job so the app chrome is excluded', () => {
    render(<Harness items={[{ product: label() }]} />);
    act(() => { screen.getByText('do print').click(); });
    expect(document.body.classList.contains('barcode-print-active')).toBe(true);
  });

  it('tears the sheet down on afterprint and clears the body class', () => {
    render(<Harness items={[{ product: label() }]} />);
    act(() => { screen.getByText('do print').click(); });
    expect(screen.getByTestId('barcode-print-sheet')).toBeInTheDocument();

    act(() => { window.dispatchEvent(new Event('afterprint')); });

    expect(screen.queryByTestId('barcode-print-sheet')).toBeNull();
    expect(document.body.classList.contains('barcode-print-active')).toBe(false);
  });

  it('prints one label per product in a batch and nothing else', () => {
    render(
      <Harness
        items={[
          { product: label({ sku: 'SKU-1' }) },
          { product: label({ sku: 'SKU-2', barcode: '100' }) },
          { product: label({ sku: 'SKU-3', barcode: 'OPL000000003' }) },
        ]}
      />,
    );
    act(() => { screen.getByText('do print').click(); });

    const sheet = printRoot() as HTMLElement;
    expect(window.print).toHaveBeenCalledTimes(1);
    expect(sheet.querySelectorAll('[data-testid="barcode-svg"]').length).toBe(3);
    expect(sheet.textContent).toContain('SKU-1');
    expect(sheet.textContent).toContain('SKU-2');
    expect(sheet.textContent).toContain('SKU-3');
  });

  it('does not print an empty job', () => {
    render(<Harness items={[]} />);
    act(() => { screen.getByText('do print').click(); });
    expect(window.print).not.toHaveBeenCalled();
    expect(screen.queryByTestId('barcode-print-sheet')).toBeNull();
  });
});
