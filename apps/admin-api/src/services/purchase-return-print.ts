/**
 * Purchase return (debit note) print document.
 *
 * `purchase_returns` stores ONLY `grand_total` — there are no subtotal,
 * discount, round-off or GST columns. This renderer therefore prints a single
 * total row and must never fabricate a tax breakdown. `pi_items`-style tax
 * columns do not exist for purchase returns, so none are rendered.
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

export type PrintPurchaseReturn = {
  return_number: string;
  return_date: string;
  status: string;
  reason: string | null;
  remarks: string | null;
  supplier_name: string | null;
  supplier_mobile: string | null;
  grn_number: string | null;
  invoice_number: string | null;
  grand_total: number | string;
};

export type PrintPurchaseReturnItem = {
  sku: string | null;
  name: string;
  quantity: number | string;
  unit_cost: number | string;
  line_total: number | string;
  reason: string | null;
  image_src: string | null;
};

const ITEM_COLUMNS: DocColumn<PrintPurchaseReturnItem>[] = [
  thumbColumn<PrintPurchaseReturnItem>(),
  descriptionColumn<PrintPurchaseReturnItem>(),
  textColumn<PrintPurchaseReturnItem>("Qty", "10%", (item) => qty(item.quantity)),
  textColumn<PrintPurchaseReturnItem>("Unit Cost", "20%", (item) => money(item.unit_cost)),
  textColumn<PrintPurchaseReturnItem>("Line Total", "24%", (item) => money(item.line_total)),
];

function returnTotals(doc: PrintPurchaseReturn): TotalRow[] {
  return [{ label: "Grand Total", value: money(doc.grand_total), style: "grand" }];
}

export function renderPurchaseReturnDocument(
  doc: PrintPurchaseReturn,
  items: PrintPurchaseReturnItem[],
  settings: PrintSettings,
): string {
  return composeDocument<PrintPurchaseReturnItem>(
    {
      title: `Debit Note ${doc.return_number}`,
      docTitle: "Debit Note",
      party: {
        label: "Supplier",
        name: doc.supplier_name,
        lines: [{ text: doc.supplier_mobile ?? "" }],
      },
      meta: [
        { label: "Return No.", value: doc.return_number },
        { label: "Date", value: formatDocDate(doc.return_date, settings.dateFormat) },
        { label: "Status", value: doc.status },
        { label: "GRN Ref.", value: doc.grn_number },
        { label: "Invoice Ref.", value: doc.invoice_number },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This purchase return has no line items.",
      notes: [doc.reason ? `Reason: ${doc.reason}` : null, doc.remarks].filter(Boolean).join(" — ") || null,
      totals: returnTotals(doc),
    },
    settings,
  );
}
