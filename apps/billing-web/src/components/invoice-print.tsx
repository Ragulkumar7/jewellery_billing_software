import { useMemo } from 'react';
import { useDocumentPrint } from './document-print';

// Module level so the path builder keeps a stable identity across renders and
// the print callback is not rebuilt on every keystroke elsewhere in the view.
const invoicePrintPath = (id: string) => `/api/sales/invoices/${id}/print`;

/** Prints a sales invoice document served by the authenticated API. */
export function useInvoicePrint() {
  const { printDocument, printingId, error, clearError } = useDocumentPrint({
    path: invoicePrintPath,
    label: 'invoice',
  });
  return useMemo(
    () => ({ printInvoice: printDocument, printingId, error, clearError }),
    [printDocument, printingId, error, clearError],
  );
}
