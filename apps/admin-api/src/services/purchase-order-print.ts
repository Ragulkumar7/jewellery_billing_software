/**
 * Purchase order print document.
 *
 * `po_items` has no `gst_rate` column, so this document deliberately renders
 * no per-line GST column. The order-level `purchase_orders.gst_amount` is
 * printed in the totals block as stored.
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

export type PrintPurchaseOrder = {
  po_number: string;
  po_date: string;
  expected_delivery: string | null;
  status: string;
  notes: string | null;
  supplier_name: string | null;
  supplier_mobile: string | null;
  supplier_address: string | null;
  supplier_gst_number: string | null;
  subtotal: number | string;
  discount: number | string;
  gst_amount: number | string;
  round_off: number | string;
  grand_total: number | string;
};

export type PrintPurchaseOrderItem = {
  sku: string | null;
  name: string;
  purity: string | null;
  unit: string | null;
  net_weight: number | string;
  quantity: number | string;
  unit_cost: number | string;
  line_total: number | string;
  image_src: string | null;
};

const ITEM_COLUMNS: DocColumn<PrintPurchaseOrderItem>[] = [
  thumbColumn<PrintPurchaseOrderItem>(),
  descriptionColumn<PrintPurchaseOrderItem>("Item / Description"),
  textColumn<PrintPurchaseOrderItem>("Purity", "8%", (item) => item.purity ?? "—"),
  textColumn<PrintPurchaseOrderItem>("Net Wt", "12%", (item) => grams(item.net_weight)),
  textColumn<PrintPurchaseOrderItem>("Qty", "7%", (item) => qty(item.quantity)),
  textColumn<PrintPurchaseOrderItem>("Unit", "8%", (item) => item.unit ?? "—"),
  textColumn<PrintPurchaseOrderItem>("Unit Cost", "14%", (item) => money(item.unit_cost)),
  textColumn<PrintPurchaseOrderItem>("Line Total", "16%", (item) => money(item.line_total)),
];

function orderTotals(order: PrintPurchaseOrder): TotalRow[] {
  const storedDiscount = Number(order.discount) || 0;
  const rows: TotalRow[] = [{ label: "Taxable Value", value: money(order.subtotal) }];
  if (storedDiscount > 0) rows.push({ label: "Discount", value: `−${money(storedDiscount)}` });
  rows.push({ label: "GST", value: money(order.gst_amount) });
  if (Number(order.round_off) !== 0) rows.push({ label: "Round Off", value: money(order.round_off) });
  rows.push({ label: "Grand Total", value: money(order.grand_total), style: "grand" });
  return rows;
}

export function renderPurchaseOrderDocument(
  order: PrintPurchaseOrder,
  items: PrintPurchaseOrderItem[],
  settings: PrintSettings,
): string {
  return composeDocument<PrintPurchaseOrderItem>(
    {
      title: `Purchase Order ${order.po_number}`,
      docTitle: "Purchase Order",
      party: {
        label: "Supplier",
        name: order.supplier_name,
        lines: [
          { text: order.supplier_mobile ?? "" },
          { text: order.supplier_address ?? "" },
          { text: order.supplier_gst_number ? `GSTIN: ${order.supplier_gst_number}` : "" },
        ],
      },
      meta: [
        { label: "PO No.", value: order.po_number },
        { label: "Date", value: formatDocDate(order.po_date, settings.dateFormat) },
        { label: "Expected Delivery", value: order.expected_delivery ? formatDocDate(order.expected_delivery, settings.dateFormat) : null },
        { label: "Status", value: order.status },
      ],
      columns: ITEM_COLUMNS,
      rows: items,
      emptyText: "This purchase order has no line items.",
      notes: order.notes,
      totals: orderTotals(order),
    },
    settings,
  );
}
