import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Printer, X } from 'lucide-react';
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

export type DocumentPrintOptions = {
  /** Build the print endpoint for a record id, e.g. (id) => `/api/purchase-orders/${id}/print`. */
  path: (id: string) => string;
  /** Human name of the document, used only in operator-facing error messages. */
  label: string;
};

/**
 * Prints a document served by the authenticated API.
 *
 * The document is fetched through `apiText` (bearer session) rather than by
 * navigating the browser to the API URL, because a navigation sends no
 * Authorization header and the endpoint correctly answers 401.
 */
export function useDocumentPrint({ path, label }: DocumentPrintOptions) {
  const [printingId, setPrintingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Guards against a second print while one is in flight.
  const busy = useRef(false);
  const activeWindow = useRef<Window | null>(null);

  const printDocument = useCallback(async (id: string) => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setPrintingId(id);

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
      const html = await apiText(path(id));
      if (!html || !html.includes('<html')) throw new Error(`The ${label} document was empty`);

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
          ? `You do not have permission to print this ${label} (${cause.message}).`
          : `Unable to prepare the ${label} for printing: ${cause instanceof Error ? cause.message : 'unknown error'}`,
      );
    } finally {
      busy.current = false;
      setPrintingId(null);
    }
  }, [path, label]);

  // A pending print must not leave the UI stuck in a printing state, and a
  // still-open print window must not be orphaned by unmounting.
  useEffect(() => () => {
    busy.current = false;
    const win = activeWindow.current;
    activeWindow.current = null;
    if (win && !win.closed) win.close();
  }, []);

  return { printDocument, printingId, error, clearError: useCallback(() => setError(null), []) };
}

const PRINT_BUTTON_CLASS =
  'flex h-8 items-center gap-1.5 rounded-md bg-[#4714a1] px-3 text-[11px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50';

export type DocumentPrintButtonProps = {
  id: string;
  path: (id: string) => string;
  label: string;
  permissions: string[];
  permission: string;
  className?: string;
};

/**
 * The permission check is split from the control so a viewer without the scope
 * never mounts the hook: hooks cannot be called conditionally.
 */
export function DocumentPrintButton({ permissions, permission, ...rest }: DocumentPrintButtonProps) {
  if (!permissions.includes('*') && !permissions.includes(permission)) return null;
  return <PrintButtonControl {...rest} className={rest.className ?? PRINT_BUTTON_CLASS} />;
}

function PrintButtonControl({
  id,
  path,
  label,
  className,
}: Omit<DocumentPrintButtonProps, 'permissions' | 'permission'> & { className: string }) {
  const { printDocument, printingId, error, clearError } = useDocumentPrint({ path, label });
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        onClick={() => printDocument(id)}
        disabled={printingId !== null}
        className={className}
        title={`Print / PDF this ${label}`}
      >
        <Printer size={14} /> {printingId === id ? 'Preparing…' : 'Print / PDF'}
      </button>
      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-none" />
          <span className="flex-1">{error}</span>
          <button onClick={clearError} className="flex-none text-red-500 hover:text-red-700" title="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
