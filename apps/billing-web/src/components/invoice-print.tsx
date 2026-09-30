import { useCallback, useEffect, useRef, useState } from 'react';
import { apiText, ApiError } from '@/lib/api';

// Bounded wait for the logo + product thumbnails. Printing must not hang
// forever on a slow or unreachable CDN, so we give up after this and print
// whatever rendered.
const IMAGE_WAIT_TIMEOUT_MS = 3000;
const PRINT_TEARDOWN_MS = 1000;

function waitForImages(win: Window, timeoutMs: number): Promise<void> {
  const doc = win.document;
  const pending = Array.from(doc.images).filter((image) => !image.complete);
  if (pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let remaining = pending.length;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      win.clearTimeout(timer);
      for (const image of pending) {
        image.removeEventListener('load', onSettled);
        image.removeEventListener('error', onSettled);
      }
      resolve();
    };
    const onSettled = () => {
      remaining -= 1;
      if (remaining === 0) finish();
    };
    const timer = win.setTimeout(finish, timeoutMs);
    for (const image of pending) {
      image.addEventListener('load', onSettled);
      image.addEventListener('error', onSettled);
    }
  });
}

/**
 * Prints an invoice document served by the authenticated API.
 *
 * The document is fetched through `apiText` (bearer session) rather than by
 * navigating the browser to the API URL, because a navigation sends no
 * Authorization header and the endpoint correctly answers 401.
 */
export function useInvoicePrint() {
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Guards against a second print while one is in flight.
  const busy = useRef(false);
  const activeWindow = useRef<Window | null>(null);

  const printInvoice = useCallback(async (invoiceId: string) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setPrintingId(invoiceId);

    // Open the window synchronously, before the fetch. Popup blockers only
    // honour a user gesture, which the awaited request below would consume.
    const win = window.open('', '_blank', 'width=900,height=1200');
    if (!win) {
      busy.current = false;
      setPrintingId(null);
      setError('The print window was blocked. Allow pop-ups for this site and try again.');
      return;
    }
    activeWindow.current = win;

    try {
      const html = await apiText(`/api/sales/invoices/${invoiceId}/print`);
      if (!html || !html.includes('<html')) throw new Error('The invoice document was empty');

      win.document.open();
      win.document.write(html);
      win.document.close();

      await waitForImages(win, IMAGE_WAIT_TIMEOUT_MS);
      // Re-check: the user may have closed the tab while images were loading.
      if (win.closed) return;
      win.focus();
      win.print();

      const finish = () => {
        win.removeEventListener('afterprint', finish);
        activeWindow.current = null;
        if (!win.closed) win.close();
      };
      win.addEventListener('afterprint', finish);
      // Covers engines that never fire afterprint. Starts only once print() has
      // been called, so it cannot close the window while images are still loading.
      win.setTimeout(finish, PRINT_TEARDOWN_MS);
    } catch (cause) {
      activeWindow.current = null;
      if (!win.closed) win.close();
      setError(
        cause instanceof ApiError && cause.status === 403
          ? `You do not have permission to print this invoice (${cause.message}).`
          : `Unable to prepare the invoice for printing: ${cause instanceof Error ? cause.message : 'unknown error'}`,
      );
    } finally {
      busy.current = false;
      setPrintingId(null);
    }
  }, []);

  // A pending print must not leave the UI stuck in a printing state, and a
  // still-open print window must not be orphaned by unmounting.
  useEffect(() => () => {
    busy.current = false;
    const win = activeWindow.current;
    activeWindow.current = null;
    if (win && !win.closed) win.close();
  }, []);

  return { printInvoice, printingId, error, clearError: useCallback(() => setError(null), []) };
}
