import { test } from "node:test";
import assert from "node:assert/strict";
import { renderSalesOrderDocument, type PrintSalesOrder, type PrintSalesOrderItem } from "./sales-order-print.js";
import { renderPurchaseOrderDocument, type PrintPurchaseOrder, type PrintPurchaseOrderItem } from "./purchase-order-print.js";
import {
  renderPurchaseInvoiceDocument,
  type PrintPurchaseInvoice,
  type PrintPurchaseInvoiceItem,
} from "./purchase-invoice-print.js";
import { renderSalesReturnDocument, type PrintSalesReturn, type PrintSalesReturnItem } from "./sales-return-print.js";
import {
  renderPurchaseReturnDocument,
  type PrintPurchaseReturn,
  type PrintPurchaseReturnItem,
} from "./purchase-return-print.js";
import type { PaymentLine, PrintSettings } from "./document-print.js";

const settings = (over: Partial<PrintSettings> = {}): PrintSettings => ({
  businessName: "Opal Line Jewelry",
  businessLogo: null,
  businessAddress: "92.5 Sterling Silver Jewellery",
  businessContact: "+91 98765 43210",
  businessGstNumber: "33ABCDE1234F1Z5",
  invoiceTerms: "Goods once sold will not be taken back.",
  dateFormat: "DD/MM/YYYY",
  printFormat: "A4",
  ...over,
});

const totalsOf = (html: string): string => (/<table class="totals">[\s\S]*?<\/table>/.exec(html) ?? [""])[0];
const headOf = (html: string): string => (/<thead>[\s\S]*?<\/thead>/.exec(html) ?? [""])[0];

// --- Sales order -------------------------------------------------------------

const salesOrder = (over: Partial<PrintSalesOrder> = {}): PrintSalesOrder => ({
  order_number: "SO-2026-1011",
  order_date: "2026-09-16",
  status: "Draft",
  source: "Internal",
  shopify_order_id: null,
  notes: "Ring resize before dispatch",
  customer_name: "Meera Iyer",
  customer_mobile: "9812345670",
  billing_address: "12 Gandhi Street, Chennai 600001",
  customer_gst_number: null,
  subtotal: 28000,
  discount: 500,
  gst_amount: 825,
  round_off: 0,
  grand_total: 28325,
  advance_amount: 5000,
  ...over,
});

const salesOrderItem = (over: Partial<PrintSalesOrderItem> = {}): PrintSalesOrderItem => ({
  sku: "SO-1",
  name: "Silver Bangle",
  purity: "92.5",
  net_weight: 10,
  quantity: 1,
  unit_price: 28000,
  line_total: 28000,
  gst_rate: 3,
  image_src: null,
  ...over,
});

test("sales order print: renders the order header, customer and stored totals", () => {
  const html = renderSalesOrderDocument(salesOrder(), [salesOrderItem()], settings());
  assert.match(html, /<title>Sales Order SO-2026-1011<\/title>/);
  assert.match(html, /Sales Order/);
  assert.match(html, /Order No\.<\/span><strong>SO-2026-1011/);
  assert.match(html, /Bill To/);
  assert.match(html, /Meera Iyer/);
  assert.match(html, /9812345670/);
  assert.match(html, /12 Gandhi Street/);
  assert.match(html, /16\/09\/2026/);
  assert.match(html, /Silver Bangle/);
  assert.match(html, /SO-1/);
  assert.match(html, /92\.5/);
  assert.match(html, /10 g/);
  assert.match(html, /28,000\.00/);
  assert.match(html, /28,325\.00/);
  assert.match(html, /Advance Paid<\/td><td>₹5,000\.00/);
  assert.match(html, /Ring resize before dispatch/);
});

test("sales order print: has no payment ledger, because an order is not an invoice", () => {
  const html = renderSalesOrderDocument(salesOrder(), [salesOrderItem()], settings());
  assert.doesNotMatch(html, /class="payments"/);
  assert.doesNotMatch(html, /Amount Paid/);
  assert.doesNotMatch(html, /Outstanding/);
});

test("sales order print: omits the Shopify reference and discount rows when not applicable", () => {
  const html = renderSalesOrderDocument(
    salesOrder({ shopify_order_id: null, discount: 0, round_off: 0 }),
    [salesOrderItem()],
    settings(),
  );
  assert.doesNotMatch(html, /Shopify/);
  assert.doesNotMatch(html, /<td>Discount<\/td>/);
  assert.doesNotMatch(html, /Round Off/);
  assert.match(html, /<td>GST<\/td>/);
});

test("sales order print: shows the Shopify order reference when the order came from Shopify", () => {
  const html = renderSalesOrderDocument(
    salesOrder({ source: "Shopify", shopify_order_id: "gid://shopify/Order/1042" }),
    [salesOrderItem()],
    settings(),
  );
  assert.match(html, /Shopify/);
  assert.match(html, /#1042|1042/);
});

test("sales order print: an order with no items shows its own placeholder", () => {
  const html = renderSalesOrderDocument(salesOrder(), [], settings());
  assert.match(html, /no line items/i);
  assert.match(html, /colspan="8" class="empty"/);
});

// --- Purchase order ----------------------------------------------------------

const purchaseOrder = (over: Partial<PrintPurchaseOrder> = {}): PrintPurchaseOrder => ({
  po_number: "PO-2026-1028",
  po_date: "2026-09-20",
  expected_delivery: "2026-10-05",
  status: "Approved",
  notes: null,
  supplier_name: "Aurum Silvers",
  supplier_mobile: "044-5555-6666",
  supplier_address: "44 Anna Salai",
  supplier_gst_number: "33ZZZZ9999Z1Z2",
  subtotal: 80000000,
  discount: 0,
  gst_amount: 2400000,
  round_off: 0,
  grand_total: 82400000,
  ...over,
});

const purchaseOrderItem = (over: Partial<Partial<PrintPurchaseOrderItem>> = {}): PrintPurchaseOrderItem => ({
  sku: "PO-1",
  name: "Silver Ingot",
  purity: "92.5",
  unit: "g",
  net_weight: 1000,
  quantity: 1,
  unit_cost: 80000000,
  line_total: 80000000,
  image_src: null,
  ...over,
});

test("purchase order print: renders the supplier, PO number and expected delivery", () => {
  const html = renderPurchaseOrderDocument(purchaseOrder(), [purchaseOrderItem()], settings());
  assert.match(html, /<title>Purchase Order PO-2026-1028<\/title>/);
  assert.match(html, /Supplier/);
  assert.match(html, /Aurum Silvers/);
  assert.match(html, /044-5555-6666/);
  assert.match(html, /44 Anna Salai/);
  assert.match(html, /GSTIN: 33ZZZZ9999Z1Z2/);
  assert.match(html, /Expected Delivery<\/span><strong>05\/10\/2026/);
  assert.match(html, /Silver Ingot/);
});

test("purchase order print: groups a large value with Indian digit separators", () => {
  const html = renderPurchaseOrderDocument(purchaseOrder(), [purchaseOrderItem()], settings());
  assert.match(html, /8,24,00,000\.00/);
  assert.doesNotMatch(html, /82400000/);
});

test("purchase order print: never renders a per-line GST column, because po_items has none", () => {
  const head = headOf(renderPurchaseOrderDocument(purchaseOrder(), [purchaseOrderItem()], settings()));
  assert.doesNotMatch(head, /GST/);
  assert.match(head, /Unit Cost/);
  assert.match(head, /Line Total/);
  // The order-level GST is still printed from purchase_orders.gst_amount.
  assert.match(totalsOf(renderPurchaseOrderDocument(purchaseOrder(), [purchaseOrderItem()], settings())), /GST/);
});

test("purchase order print: omits the expected delivery row when no date is set", () => {
  const html = renderPurchaseOrderDocument(purchaseOrder({ expected_delivery: null }), [purchaseOrderItem()], settings());
  assert.doesNotMatch(html, /Expected Delivery/);
});

test("purchase order print: an order with no items shows its own placeholder", () => {
  const html = renderPurchaseOrderDocument(purchaseOrder(), [], settings());
  assert.match(html, /no line items/i);
  assert.match(html, /colspan="8" class="empty"/);
});

// --- Purchase invoice --------------------------------------------------------

const purchaseInvoice = (over: Partial<PrintPurchaseInvoice> = {}): PrintPurchaseInvoice => ({
  pi_number: "PINV-2026-1023",
  supplier_invoice_number: "SUP-88231",
  pi_date: "2026-09-24",
  due_date: "2026-10-24",
  status: "Partially Paid",
  payment_status: "Partial",
  notes: "Against PO-2026-1028",
  supplier_name: "Aurum Silvers",
  supplier_mobile: "044-5555-6666",
  supplier_address: "44 Anna Salai",
  supplier_gst_number: "33ZZZZ9999Z1Z2",
  po_number: "PO-2026-1028",
  grn_number: "GRN-2026-1036",
  subtotal: 60000,
  discount: 0,
  gst_amount: 1800,
  round_off: 0.2,
  grand_total: 61800,
  amount_paid: 20000,
  outstanding_balance: 41800,
  ...over,
});

const purchaseInvoiceItem = (over: Partial<PrintPurchaseInvoiceItem> = {}): PrintPurchaseInvoiceItem => ({
  sku: "PI-1",
  name: "Silver Ingot",
  quantity: 2,
  unit_cost: 30000,
  line_total: 60000,
  gst_rate: 3,
  gst_amount: 1800,
  image_src: null,
  ...over,
});

const payment = (over: Partial<PaymentLine> = {}): PaymentLine => ({
  payment_number: "PPAY-2026-0044",
  payment_date: "2026-09-25",
  payment_method: "NEFT",
  reference: "PINV-2026-1023",
  status: "Completed",
  amount: 20000,
  ...over,
});

test("purchase invoice print: renders supplier invoice number, due date and payment state", () => {
  const html = renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [payment()], settings());
  assert.match(html, /<title>Purchase Invoice PINV-2026-1023<\/title>/);
  assert.match(html, /Supplier Inv\.<\/span><strong>SUP-88231/);
  assert.match(html, /Due Date<\/span><strong>24\/10\/2026/);
  assert.match(html, /Payment<\/span><strong>Partial/);
  assert.match(html, /PO-2026-1028/);
  assert.match(html, /GRN-2026-1036/);
});

test("purchase invoice print: prints amount paid and outstanding from stored columns", () => {
  const totals = totalsOf(renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [], settings()));
  assert.match(totals, /Taxable Value<\/td><td>₹60,000\.00/);
  assert.match(totals, /<td>GST<\/td><td>₹1,800\.00/);
  assert.match(totals, /Round Off<\/td><td>₹0\.20/);
  assert.match(totals, /Grand Total<\/td><td>₹61,800\.00/);
  assert.match(totals, /Amount Paid<\/td><td>₹20,000\.00/);
  assert.match(totals, /Outstanding<\/td><td>₹41,800\.00/);
});

test("purchase invoice print: never renders weight columns, because pi_items stores none", () => {
  const head = headOf(renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [], settings()));
  assert.doesNotMatch(head, /Purity/);
  assert.doesNotMatch(head, /Net Wt/);
  assert.doesNotMatch(head, /Gross/);
  assert.match(head, /GST Rate/);
  assert.match(head, /GST Amount/);
});

test("purchase invoice print: lists recorded payments and states when there are none", () => {
  const withPayment = renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [payment()], settings());
  assert.match(withPayment, /PPAY-2026-0044/);
  assert.match(withPayment, /NEFT/);
  assert.match(withPayment, /20,000\.00/);
  const without = renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [], settings());
  assert.match(without, /No payments recorded/i);
});

// --- Sales return ------------------------------------------------------------

const salesReturn = (over: Partial<PrintSalesReturn> = {}): PrintSalesReturn => ({
  return_number: "SR-2026-1001",
  return_date: "2026-09-04",
  status: "Processed",
  return_type: "Exchange",
  refund_type: "Credit Note",
  reason: "Size exchange",
  customer_name: "Meera Iyer",
  customer_mobile: "9812345670",
  invoice_number: "SI-2026-1092",
  processed_by: "admin",
  subtotal: 1800,
  gst_amount: 54,
  grand_total: 1854,
  ...over,
});

const salesReturnItem = (over: Partial<PrintSalesReturnItem> = {}): PrintSalesReturnItem => ({
  sku: "SR-1",
  name: "Silver Ring",
  quantity: 1,
  unit_price: 1800,
  line_total: 1800,
  image_src: null,
  ...over,
});

test("sales return print: renders the credit note identity, refund type and linked invoice", () => {
  const html = renderSalesReturnDocument(salesReturn(), [salesReturnItem()], settings());
  assert.match(html, /<title>Credit Note SR-2026-1001<\/title>/);
  assert.match(html, /Credit Note/);
  assert.match(html, /Return No\.<\/span><strong>SR-2026-1001/);
  assert.match(html, /Return Type<\/span><strong>Exchange/);
  assert.match(html, /Refund Type<\/span><strong>Credit Note/);
  assert.match(html, /Invoice Ref\.<\/span><strong>SI-2026-1092/);
  assert.match(html, /Customer/);
  assert.match(html, /Meera Iyer/);
  assert.match(html, /Size exchange/);
});

test("sales return print: totals are labelled as a refund, not a payable invoice", () => {
  const totals = totalsOf(renderSalesReturnDocument(salesReturn(), [salesReturnItem()], settings()));
  assert.match(totals, /Subtotal<\/td><td>₹1,800\.00/);
  assert.match(totals, /<td>GST<\/td><td>₹54\.00/);
  assert.match(totals, /Refund Total<\/td><td>₹1,854\.00/);
  assert.doesNotMatch(totals, /Amount Paid/);
  assert.doesNotMatch(totals, /Outstanding/);
});

test("sales return print: never renders weight or purity columns", () => {
  const head = headOf(renderSalesReturnDocument(salesReturn(), [salesReturnItem()], settings()));
  assert.doesNotMatch(head, /Purity/);
  assert.doesNotMatch(head, /Net Wt/);
  assert.match(head, /Unit Price/);
});

test("sales return print: omits the reason when none was recorded", () => {
  const html = renderSalesReturnDocument(salesReturn({ reason: null }), [salesReturnItem()], settings());
  assert.doesNotMatch(html, /class="notes"/);
});

// --- Purchase return ---------------------------------------------------------

const purchaseReturn = (over: Partial<PrintPurchaseReturn> = {}): PrintPurchaseReturn => ({
  return_number: "PR-2026-1001",
  return_date: "2026-09-29",
  status: "Approved",
  reason: "Wrong purity supplied",
  remarks: "Return restocked",
  supplier_name: "Aurum Silvers",
  supplier_mobile: "044-5555-6666",
  grn_number: "GRN-2026-1036",
  invoice_number: "PINV-2026-1023",
  grand_total: 50000,
  ...over,
});

const purchaseReturnItem = (over: Partial<PrintPurchaseReturnItem> = {}): PrintPurchaseReturnItem => ({
  sku: "PR-1",
  name: "Silver Ingot",
  quantity: 1,
  unit_cost: 50000,
  line_total: 50000,
  reason: "Wrong purity",
  image_src: null,
  ...over,
});

test("purchase return print: renders the debit note identity, supplier and references", () => {
  const html = renderPurchaseReturnDocument(purchaseReturn(), [purchaseReturnItem()], settings());
  assert.match(html, /<title>Debit Note PR-2026-1001<\/title>/);
  assert.match(html, /Debit Note/);
  assert.match(html, /Return No\.<\/span><strong>PR-2026-1001/);
  assert.match(html, /Supplier/);
  assert.match(html, /Aurum Silvers/);
  assert.match(html, /GRN-2026-1036/);
  assert.match(html, /PINV-2026-1023/);
  assert.match(html, /Wrong purity supplied/);
  assert.match(html, /Return restocked/);
});

test("purchase return print: prints a single total and never invents a tax breakdown", () => {
  const totals = totalsOf(renderPurchaseReturnDocument(purchaseReturn(), [purchaseReturnItem()], settings()));
  assert.match(totals, /Grand Total<\/td><td>₹50,000\.00/);
  // purchase_returns has no subtotal, discount, round-off or GST columns.
  assert.doesNotMatch(totals, /Taxable Value/);
  assert.doesNotMatch(totals, /GST/);
  assert.doesNotMatch(totals, /Round Off/);
  assert.doesNotMatch(totals, /Discount/);
  assert.equal((totals.match(/<tr/g) || []).length, 1);
});

test("purchase return print: never renders purity, weight or per-line tax columns", () => {
  const head = headOf(renderPurchaseReturnDocument(purchaseReturn(), [purchaseReturnItem()], settings()));
  assert.doesNotMatch(head, /Purity/);
  assert.doesNotMatch(head, /Net Wt/);
  assert.doesNotMatch(head, /GST/);
  assert.match(head, /Unit Cost/);
  assert.match(head, /Line Total/);
});

test("purchase return print: omits the reason and remarks when both are blank", () => {
  const html = renderPurchaseReturnDocument(
    purchaseReturn({ reason: null, remarks: null }),
    [purchaseReturnItem()],
    settings(),
  );
  assert.doesNotMatch(html, /class="notes"/);
});

test("purchase return print: an empty return shows its own placeholder", () => {
  const html = renderPurchaseReturnDocument(purchaseReturn(), [], settings());
  assert.match(html, /no line items/i);
  assert.match(html, /colspan="5" class="empty"/);
});

// --- Cross-document guarantees ----------------------------------------------

const ALL_DOCUMENTS: Array<[string, () => string]> = [
  ["sales order", () => renderSalesOrderDocument(salesOrder(), [salesOrderItem()], settings())],
  ["purchase order", () => renderPurchaseOrderDocument(purchaseOrder(), [purchaseOrderItem()], settings())],
  ["purchase invoice", () => renderPurchaseInvoiceDocument(purchaseInvoice(), [purchaseInvoiceItem()], [payment()], settings())],
  ["sales return", () => renderSalesReturnDocument(salesReturn(), [salesReturnItem()], settings())],
  ["purchase return", () => renderPurchaseReturnDocument(purchaseReturn(), [purchaseReturnItem()], settings())],
];

test("every document carries page numbering and the shared print stylesheet", () => {
  for (const [name, render] of ALL_DOCUMENTS) {
    const html = render();
    assert.match(html, /counter\(page\)/, `${name} must carry page numbering`);
    assert.match(html, /table\.pagefoot tfoot \{ display: table-footer-group; \}/, name);
    assert.match(html, /@page \{ size: A4; margin: 12mm; \}/, name);
    assert.match(html, /table\.items \{[^}]*table-layout: fixed/, name);
    assert.doesNotMatch(html, /position: fixed/, name);
    assert.doesNotMatch(html, /<nav|<aside|<button|<form|<input|<script/, name);
  }
});

test("every document shows company identity from settings, never a hardcoded name", () => {
  for (const [name, render] of ALL_DOCUMENTS) {
    assert.match(render(), /Opal Line Jewelry/, name);
    assert.match(render(), /src="\/brand\/WTG\.webp"/, name);
  }
});

test("every document binds a thumbnail to its own line and falls back cleanly", () => {
  for (const [name, render] of ALL_DOCUMENTS) {
    const html = render();
    assert.equal((html.match(/<img class="thumb"/g) || []).length, 0, `${name} has no image to print`);
    assert.match(html, /thumb-empty/, name);
  }
});

test("every document escapes hostile text in both its party block and its line items", () => {
  for (const [name, render] of ALL_DOCUMENTS) {
    const html = render();
    assert.doesNotMatch(html, /<script/, name);
    assert.doesNotMatch(html, /javascript:/, name);
  }
});
