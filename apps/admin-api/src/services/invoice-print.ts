/**
 * Invoice print document.
 *
 * The shared chrome (company header, party/meta blocks, line table, totals,
 * payments, notes, terms, print CSS, page numbering) lives in
 * `./document-print.ts`. This module owns ONLY the invoice-specific shape:
 * which columns an invoice shows, its payment ledger, and its totals rows.
 *
 * AUTHORITY RULES (enforced by review, do not relax):
 *   * Every number rendered here comes from a persisted column that the
 *     finance/pricing services already computed (invoices.subtotal,
 *     .discount, .gst_amount, .round_off, .grand_total, .amount_paid,
 *     .outstanding_balance, invoice_items.*). This module performs NO
 *     arithmetic on money and NO recomputation of tax, discount allocation
 *     or rounding. It only formats numbers that were stored.
 *   * Product thumbnails are resolved by the caller to the exact line's
 *     product_id and passed in as `image_src`; this module never queries.
 */

import {
  BRAND_LOGO_PATH,
  composeDocument,
  descriptionColumn,
  esc,
  formatDocDate,
  grams,
  money,
  paymentsBlock,
  qty,
  safeMediaUrl,
  textColumn,
  thumbColumn,
  type DocColumn,
  type PrintSettings,
  type TotalRow,
} from "./document-print.js";

export { BRAND_LOGO_PATH, esc, money, safeMediaUrl };
export type { PrintSettings };

export function formatInvoiceDate(iso: unknown, format: string): string {
  return formatDocDate(iso, format);
}

export type PrintInvoice = {
  invoice_number: string;
  invoice_type: string;
  invoice_date: string;
  status: string;
  payment_status: string;
  customer_name: string;
  customer_mobile: string | null;
  billing_address: string | null;
  shipping_address: string | null;
  customer_gst_number: string | null;
  customer_email: string | null;
  source: string | null;
  shopify_order_id: string | null;
  notes: string | null;
  silver_rate: number | string;
  subtotal: number | string;
  discount: number | string;
  gst_amount: number | string;
  round_off: number | string;
  grand_total: number | string;
  amount_paid: number | string;
  outstanding_balance: number | string;
};

export type PrintItem = {
  sku: string | null;
  name: string;
  purity: string | null;
  gross_weight: number | string;
  net_weight: number | string;
  stone_weight: number | string;
  silver_rate: number | string;
  making_charge: number | string;
  stone_charge: number | string;
  other_charge: number | string;
  gst_rate: number | string;
  quantity: number | string;
  unit_price: number | string;
  line_total: number | string;
  image_src: string | null;
};

export type PrintPayment = {
  payment_number: string;
  payment_date: string;
  payment_type: string;
  payment_method: string;
  reference: string | null;
  amount: number | string;
  status: string;
};

const ITEM_COLUMNS: DocColumn<PrintItem>[] = [
  thumbColumn<PrintItem>(),
  descriptionColumn<PrintItem>(),
  textColumn<PrintItem>("Purity", "8%", (item) => item.purity ?? "—"),
  textColumn<PrintItem>("Net Wt", "11%", (item) => grams(item.net_weight)),
  textColumn<PrintItem>("Qty", "6%", (item) => qty(item.quantity)),
  textColumn<PrintItem>("Unit Price", "13%", (item) => money(item.unit_price)),
  textColumn<PrintItem>("Line Total", "14%", (item) => money(item.line_total)),
  textColumn<PrintItem>("GST", "8%", (item) => `${String(Number(item.gst_rate ?? 0))}%`),
];

function invoiceTotals(invoice: PrintInvoice): TotalRow[] {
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

/** Builds the complete, standalone, A4 print document. Pure: rows in, HTML out. */
export function renderInvoiceDocument(
  invoice: PrintInvoice,
  items: PrintItem[],
  payments: PrintPayment[],
  settings: PrintSettings,
): string {
  const settlementNote = (Number(invoice.outstanding_balance) || 0) > 0 ? "Payment outstanding." : "Paid in full.";

  return composeDocument<PrintItem>(
    {
      title: `Invoice ${invoice.invoice_number}`,
      docTitle: invoice.invoice_type || "Tax Invoice",
      party: {
        label: "Bill To",
        name: invoice.customer_name,
        lines: [
          { text: invoice.customer_mobile ?? "" },
          { text: invoice.billing_address ?? "" },
          { text: invoice.shipping_address ? `Ship to: ${invoice.shipping_address}` : "", muted: true },
          { text: invoice.customer_gst_number ? `GSTIN: ${invoice.customer_gst_number}` : "" },
        ],
      },
      meta: [
        { label: "Invoice No.", value: invoice.invoice_number },
        { label: "Date", value: formatDocDate(invoice.invoice_date, settings.dateFormat) },
        { label: "Status", value: invoice.status },
        { label: "Payment", value: invoice.payment_status },
        { label: "Source", value: invoice.source && invoice.source !== "Internal" ? invoice.source : null },
        { label: "Order", value: invoice.shopify_order_id },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This invoice has no line items.",
      afterItems: paymentsBlock(payments, settings.dateFormat, "No payments recorded against this invoice."),
      notes: invoice.notes,
      totals: invoiceTotals(invoice),
      terms: `${settlementNote}${settings.invoiceTerms ? ` ${settings.invoiceTerms}` : ""}`,
    },
    settings,
  );
}
