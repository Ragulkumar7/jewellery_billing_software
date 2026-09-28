import { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ProductLabel, type LabelData } from './product-label';

const PRINT_ROOT_ID = 'barcode-print-root';
const PRINT_ACTIVE_CLASS = 'barcode-print-active';
const PRINT_TEARDOWN_MS = 1000;

export type PrintableLabel = { product: LabelData; price?: string };

function ensurePrintRoot(): HTMLElement {
  const existing = document.getElementById(PRINT_ROOT_ID);
  if (existing) return existing;
  const root = document.createElement('div');
  root.id = PRINT_ROOT_ID;
  document.body.appendChild(root);
  return root;
}

export function BarcodePrintSheet({ items }: { items: PrintableLabel[] }) {
  const [root] = useState<HTMLElement | null>(() => ensurePrintRoot());
  if (!root) return null;
  return createPortal(
    <div className="flex flex-wrap items-center justify-center gap-2" data-testid="barcode-print-sheet">
      {items.map((item, index) => (
        <ProductLabel key={`${item.product.sku}:${index}`} product={item.product} price={item.price} />
      ))}
    </div>,
    root,
  );
}

export function useBarcodePrint() {
  const [items, setItems] = useState<PrintableLabel[] | null>(null);

  const print = useCallback((next: PrintableLabel[]) => {
    setItems(next.length > 0 ? next : null);
  }, []);

  useEffect(() => {
    if (!items) return;
    document.body.classList.add(PRINT_ACTIVE_CLASS);

    const finish = () => {
      document.body.classList.remove(PRINT_ACTIVE_CLASS);
      setItems(null);
    };

    // Teardown waits for `afterprint` rather than the next line: Chrome's
    // window.print() returns immediately and snapshots the page from its own
    // preview, so unmounting synchronously can print a blank sheet. The timer
    // covers engines that never fire `afterprint`.
    window.addEventListener('afterprint', finish, { once: true });
    window.print();
    const timer = window.setTimeout(finish, PRINT_TEARDOWN_MS);

    return () => {
      window.removeEventListener('afterprint', finish);
      window.clearTimeout(timer);
      document.body.classList.remove(PRINT_ACTIVE_CLASS);
    };
  }, [items]);

  useEffect(() => () => document.body.classList.remove(PRINT_ACTIVE_CLASS), []);

  return { print, sheet: items ? <BarcodePrintSheet items={items} /> : null };
}
