/**
 * Purchase invoice print document.
 *
 * `pi_items` stores no weights, so this document has no purity/weight columns.
 * Amounts come from the persisted purchase_invoices / pi_items columns.
 */

import {
  composeDocument,
  descriptionColumn,
  formatDocDate,
  money,
  paymentsBlock,
  qty,
  textColumn,
  thumbColumn,
  type DocColumn,
  type PaymentLine,
  type PrintSettings,
  type TotalRow,
} from "./document-print.js";

export type PrintPurchaseInvoice = {
  pi_number: string;
  supplier_invoice_number: string | null;
  pi_date: string;
  due_date: string | null;
  status: string;
  payment_status: string;
  notes: string | null;
  supplier_name: string | null;
  supplier_mobile: string | null;
  supplier_address: string | null;
  supplier_gst_number: string | null;
  po_number: string | null;
  grn_number: string | null;
  subtotal: number | string;
  discount: number | string;
  gst_amount: number | string;
  round_off: number | string;
  grand_total: number | string;
  amount_paid: number | string;
  outstanding_balance: number | string;
};

export type PrintPurchaseInvoiceItem = {
  sku: string | null;
  name: string;
  quantity: number | string;
  unit_cost: number | string;
  line_total: number | string;
  gst_rate: number | string;
  gst_amount: number | string;
  image_src: string | null;
};

const ITEM_COLUMNS: DocColumn<PrintPurchaseInvoiceItem>[] = [
  thumbColumn<PrintPurchaseInvoiceItem>(),
  descriptionColumn<PrintPurchaseInvoiceItem>(),
  textColumn<PrintPurchaseInvoiceItem>("Qty", "8%", (item) => qty(item.quantity)),
  textColumn<PrintPurchaseInvoiceItem>("Unit Cost", "16%", (item) => money(item.unit_cost)),
  textColumn<PrintPurchaseInvoiceItem>("Line Total", "18%", (item) => money(item.line_total)),
  textColumn<PrintPurchaseInvoiceItem>("GST Rate", "10%", (item) => `${String(Number(item.gst_rate ?? 0))}%`),
  textColumn<PrintPurchaseInvoiceItem>("GST Amount", "12%", (item) => money(item.gst_amount)),
];

function invoiceTotals(invoice: PrintPurchaseInvoice): TotalRow[] {
  const storedDiscount = Number(invoice.discount) || 0;
  const rows: TotalRow[] = [{ label: "Taxable Value", value: money(invoice.subtotal) }];
  if (storedDiscount > 0) rows.push({ label: "Discount", value: `−${money(storedDiscount)}` });
  rows.push({ label: "GST", value: money(invoice.gst_amount) });
  if (Number(invoice.round_off) !== 0) rows.push({ label: "Round Off", value: money(invoice.round_off) });
  rows.push({ label: "Grand Total", value: money(invoice.grand_total), style: "grand" });
  rows.push({ label: "Amount Paid", value: money(invoice.amount_paid) });
  rows.push({ label: "Outstanding", value: money(invoice.outstanding_balance), style: "due" });
  return rows;
}

export function renderPurchaseInvoiceDocument(
  invoice: PrintPurchaseInvoice,
  items: PrintPurchaseInvoiceItem[],
  payments: PaymentLine[],
  settings: PrintSettings,
): string {
  return composeDocument<PrintPurchaseInvoiceItem>(
    {
      title: `Purchase Invoice ${invoice.pi_number}`,
      docTitle: "Purchase Invoice",
      party: {
        label: "Supplier",
        name: invoice.supplier_name,
        lines: [
          { text: invoice.supplier_mobile ?? "" },
          { text: invoice.supplier_address ?? "" },
          { text: invoice.supplier_gst_number ? `GSTIN: ${invoice.supplier_gst_number}` : "" },
        ],
      },
      meta: [
        { label: "PI No.", value: invoice.pi_number },
        { label: "Supplier Inv.", value: invoice.supplier_invoice_number },
        { label: "Date", value: formatDocDate(invoice.pi_date, settings.dateFormat) },
        { label: "Due Date", value: invoice.due_date ? formatDocDate(invoice.due_date, settings.dateFormat) : null },
        { label: "Status", value: invoice.status },
        { label: "Payment", value: invoice.payment_status },
        { label: "PO Ref.", value: invoice.po_number },
        { label: "GRN Ref.", value: invoice.grn_number },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This purchase invoice has no line items.",
      afterItems: paymentsBlock(payments, settings.dateFormat, "No payments recorded against this purchase invoice."),
      notes: invoice.notes,
      totals: invoiceTotals(invoice),
    },
    settings,
  );
}
