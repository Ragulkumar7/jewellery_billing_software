/**
 * Sales return (credit note) print document.
 *
 * `return_items` has no weights or GST rate, so this document renders only the
 * columns that exist. Amounts come from the persisted sales_returns rows.
 */

import {
  composeDocument,
  descriptionColumn,
  formatDocDate,
  money,
  qty,
  textColumn,
  thumbColumn,
  type DocColumn,
  type PrintSettings,
  type TotalRow,
} from "./document-print.js";

export type PrintSalesReturn = {
  return_number: string;
  return_date: string;
  status: string;
  return_type: string | null;
  refund_type: string | null;
  reason: string | null;
  customer_name: string | null;
  customer_mobile: string | null;
  invoice_number: string | null;
  processed_by: string | null;
  subtotal: number | string;
  gst_amount: number | string;
  grand_total: number | string;
};

export type PrintSalesReturnItem = {
  sku: string | null;
  name: string;
  quantity: number | string;
  unit_price: number | string;
  line_total: number | string;
  image_src: string | null;
};

const ITEM_COLUMNS: DocColumn<PrintSalesReturnItem>[] = [
  thumbColumn<PrintSalesReturnItem>(),
  descriptionColumn<PrintSalesReturnItem>(),
  textColumn<PrintSalesReturnItem>("Qty", "10%", (item) => qty(item.quantity)),
  textColumn<PrintSalesReturnItem>("Unit Price", "22%", (item) => money(item.unit_price)),
  textColumn<PrintSalesReturnItem>("Line Total", "26%", (item) => money(item.line_total)),
];

function returnTotals(doc: PrintSalesReturn): TotalRow[] {
  return [
    { label: "Subtotal", value: money(doc.subtotal) },
    { label: "GST", value: money(doc.gst_amount) },
    { label: "Refund Total", value: money(doc.grand_total), style: "grand" },
  ];
}

export function renderSalesReturnDocument(
  doc: PrintSalesReturn,
  items: PrintSalesReturnItem[],
  settings: PrintSettings,
): string {
  return composeDocument<PrintSalesReturnItem>(
    {
      title: `Credit Note ${doc.return_number}`,
      docTitle: "Credit Note",
      party: {
        label: "Customer",
        name: doc.customer_name,
        lines: [{ text: doc.customer_mobile ?? "" }],
      },
      meta: [
        { label: "Return No.", value: doc.return_number },
        { label: "Date", value: formatDocDate(doc.return_date, settings.dateFormat) },
        { label: "Status", value: doc.status },
        { label: "Return Type", value: doc.return_type },
        { label: "Refund Type", value: doc.refund_type },
        { label: "Invoice Ref.", value: doc.invoice_number },
        { label: "Processed By", value: doc.processed_by },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This sales return has no line items.",
      notes: doc.reason ? `Reason: ${doc.reason}` : null,
      totals: returnTotals(doc),
    },
    settings,
  );
}
