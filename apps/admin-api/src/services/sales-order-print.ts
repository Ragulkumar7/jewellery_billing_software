/**
 * Sales order print document.
 *
 * Columns and totals come from `sales_orders` / `sales_order_items` as
 * persisted. No arithmetic, no recomputation of tax, discount or rounding.
 */

import {
  composeDocument,
  descriptionColumn,
  formatDocDate,
  grams,
  money,
  qty,
  textColumn,
  thumbColumn,
  type DocColumn,
  type PrintSettings,
  type TotalRow,
} from "./document-print.js";

export type PrintSalesOrder = {
  order_number: string;
  order_date: string;
  status: string;
  source: string | null;
  shopify_order_id: string | null;
  notes: string | null;
  customer_name: string | null;
  customer_mobile: string | null;
  billing_address: string | null;
  customer_gst_number: string | null;
  subtotal: number | string;
  discount: number | string;
  gst_amount: number | string;
  round_off: number | string;
  grand_total: number | string;
  advance_amount: number | string;
};

export type PrintSalesOrderItem = {
  sku: string | null;
  name: string;
  purity: string | null;
  net_weight: number | string;
  quantity: number | string;
  unit_price: number | string;
  line_total: number | string;
  gst_rate: number | string;
  image_src: string | null;
};

const ITEM_COLUMNS: DocColumn<PrintSalesOrderItem>[] = [
  thumbColumn<PrintSalesOrderItem>(),
  descriptionColumn<PrintSalesOrderItem>(),
  textColumn<PrintSalesOrderItem>("Purity", "8%", (item) => item.purity ?? "—"),
  textColumn<PrintSalesOrderItem>("Net Wt", "11%", (item) => grams(item.net_weight)),
  textColumn<PrintSalesOrderItem>("Qty", "6%", (item) => qty(item.quantity)),
  textColumn<PrintSalesOrderItem>("Unit Price", "13%", (item) => money(item.unit_price)),
  textColumn<PrintSalesOrderItem>("Line Total", "14%", (item) => money(item.line_total)),
  textColumn<PrintSalesOrderItem>("GST", "8%", (item) => `${String(Number(item.gst_rate ?? 0))}%`),
];

function orderTotals(order: PrintSalesOrder): TotalRow[] {
  const storedDiscount = Number(order.discount) || 0;
  const rows: TotalRow[] = [{ label: "Taxable Value", value: money(order.subtotal) }];
  if (storedDiscount > 0) rows.push({ label: "Discount", value: `−${money(storedDiscount)}` });
  rows.push({ label: "GST", value: money(order.gst_amount) });
  if (Number(order.round_off) !== 0) rows.push({ label: "Round Off", value: money(order.round_off) });
  rows.push({ label: "Grand Total", value: money(order.grand_total), style: "grand" });
  rows.push({ label: "Advance Paid", value: money(order.advance_amount) });
  return rows;
}

export function renderSalesOrderDocument(
  order: PrintSalesOrder,
  items: PrintSalesOrderItem[],
  settings: PrintSettings,
): string {
  return composeDocument<PrintSalesOrderItem>(
    {
      title: `Sales Order ${order.order_number}`,
      docTitle: "Sales Order",
      party: {
        label: "Bill To",
        name: order.customer_name,
        lines: [
          { text: order.customer_mobile ?? "" },
          { text: order.billing_address ?? "" },
          { text: order.customer_gst_number ? `GSTIN: ${order.customer_gst_number}` : "" },
        ],
      },
      meta: [
        { label: "Order No.", value: order.order_number },
        { label: "Date", value: formatDocDate(order.order_date, settings.dateFormat) },
        { label: "Status", value: order.status },
        { label: "Source", value: order.source && order.source !== "Internal" ? order.source : null },
        { label: "Shopify", value: order.shopify_order_id },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This sales order has no line items.",
      notes: order.notes,
      totals: orderTotals(order),
      terms: settings.invoiceTerms,
    },
    settings,
  );
}
