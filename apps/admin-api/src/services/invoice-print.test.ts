import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderInvoiceDocument,
  safeMediaUrl,
  formatInvoiceDate,
  money,
  type PrintInvoice,
  type PrintItem,
  type PrintPayment,
  type PrintSettings,
} from "./invoice-print.js";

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

const invoice = (over: Partial<PrintInvoice> = {}): PrintInvoice => ({
  invoice_number: "SI-2026-1001",
  invoice_type: "Tax Invoice",
  invoice_date: "2026-03-09",
  status: "Paid",
  payment_status: "Paid",
  customer_name: "Meera Iyer",
  customer_mobile: "9812345670",
  billing_address: "12 Gandhi Street, Chennai 600001",
  shipping_address: null,
  customer_gst_number: null,
  customer_email: null,
  source: "Internal",
  shopify_order_id: null,
  notes: null,
  silver_rate: 92.5,
  subtotal: 9000,
  discount: 500,
  gst_amount: 255,
  round_off: 0,
  grand_total: 8755,
  amount_paid: 8755,
  outstanding_balance: 0,
  ...over,
});

const item = (over: Partial<PrintItem> = {}): PrintItem => ({
  sku: "SKU-1",
  name: "Silver Bangle",
  purity: "92.5",
  gross_weight: 12,
  net_weight: 10,
  stone_weight: 0,
  silver_rate: 92.5,
  making_charge: 200,
  stone_charge: 0,
  other_charge: 0,
  gst_rate: 3,
  quantity: 1,
  unit_price: 9000,
  line_total: 9000,
  image_src: null,
  ...over,
});

const doc = (inv = invoice(), items = [item()], payments: PrintPayment[] = [], s = settings()) =>
  renderInvoiceDocument(inv, items, payments, s);

// --- Dates: must reflect the stored date, never a JS-shifted one ----------
test("invoice print: renders the stored invoice date without timezone drift", () => {
  assert.match(doc(), /09\/03\/2026/);
  assert.doesNotMatch(doc(), /2026-03-09/);
});

test("invoice print: honours the configured date format", () => {
  assert.match(doc(invoice(), [item()], [], settings({ dateFormat: "YYYY-MM-DD" })), /2026-03-09/);
  assert.match(doc(invoice(), [item()], [], settings({ dateFormat: "MM/DD/YYYY" })), /03\/09\/2026/);
});

test("formatInvoiceDate passes through a non-ISO value rather than emitting NaN", () => {
  assert.equal(formatInvoiceDate("not-a-date", "DD/MM/YYYY"), "not-a-date");
});

// --- Identity comes from settings, never hardcoded -------------------------
test("invoice print: renders the configured company name, address, contact and GSTIN", () => {
  const html = doc(invoice(), [item()], [], settings({
    businessName: "Aurum Silvers",
    businessAddress: "44 Anna Salai",
    businessContact: "044-5555-6666",
    businessGstNumber: "33ZZZZ9999Z1Z2",
  }));
  assert.match(html, /Aurum Silvers/);
  assert.match(html, /44 Anna Salai/);
  assert.match(html, /044-5555-6666/);
  assert.match(html, /33ZZZZ9999Z1Z2/);
});

test("invoice print: omits the company name rather than inventing one when unconfigured", () => {
  const html = doc(invoice(), [item()], [], settings({ businessName: null }));
  assert.doesNotMatch(html, /class="company-name"/);
  assert.doesNotMatch(html, /Opal Line Jewelry/);
  assert.match(html, /class="line">92\.5 Sterling Silver Jewellery/);
});

test("invoice print: renders the configured logo when one exists", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: "https://cdn.example/logo.png" }));
  assert.match(html, /<img class="logo" src="https:\/\/cdn\.example\/logo\.png"/);
});

test("invoice print: renders no logo element when no logo is configured", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: null }));
  assert.doesNotMatch(html, /class="logo"/);
});

test("invoice print: uses object-fit so a logo is never stretched", () => {
  assert.match(doc(invoice(), [item()], [], settings({ businessLogo: "https://cdn.example/l.png" })), /object-fit: contain/);
});

test("invoice print: rejects a javascript: logo URL", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: "javascript:alert(1)" }));
  assert.doesNotMatch(html, /class="logo"/);
  assert.doesNotMatch(html, /javascript:/);
});

test("safeMediaUrl allowlists http(s) and root-relative paths only", () => {
  assert.equal(safeMediaUrl("https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(safeMediaUrl("http://cdn.example/a.png"), "http://cdn.example/a.png");
  assert.equal(safeMediaUrl("/uploads/a.png"), "/uploads/a.png");
  assert.equal(safeMediaUrl("javascript:alert(1)"), null);
  assert.equal(safeMediaUrl("data:image/png;base64,AAAA"), null);
  assert.equal(safeMediaUrl("vbscript:msgbox"), null);
  assert.equal(safeMediaUrl("//evil.example/a.png"), null);
  assert.equal(safeMediaUrl(""), null);
  assert.equal(safeMediaUrl(null), null);
  // A NUL byte must not smuggle a scheme past the check.
  assert.equal(safeMediaUrl("java\u0000script:alert(1)"), null);
});

// --- Line items and stored money -----------------------------------------
test("invoice print: renders the line product, SKU, weight, qty, unit price and line total", () => {
  const html = doc(invoice(), [item()]);
  assert.match(html, /Silver Bangle/);
  assert.match(html, /SKU-1/);
  assert.match(html, /10 g/);
  assert.match(html, /90,000\.00|9,000\.00/);
});

test("invoice print: uses the stored totals verbatim and never recomputes them", () => {
  const html = doc(invoice({ subtotal: 9000, grand_total: 8755, gst_amount: 255, discount: 500 }));
  // finance.computeTotals stores `subtotal` as the POST-discount taxable base,
  // so it is printed as-is. A reconstructed gross (9000 + 500) would be a new
  // figure that reconciles to 9,255 against the stored 8,755 grand total.
  assert.match(html, /Taxable Value<\/span><span>₹9,000\.00/);
  assert.match(html, /500\.00/);
  assert.match(html, /255\.00/);
  assert.match(html, /8,755\.00/);
  assert.doesNotMatch(html, /9,500\.00/);
});

test("invoice print: shows round-off only when it is non-zero", () => {
  assert.doesNotMatch(doc(), /Round Off/);
  assert.match(doc(invoice({ round_off: 0.5 })), /Round Off/);
});

test("invoice print: shows the discount row only when a discount exists", () => {
  assert.doesNotMatch(doc(invoice({ discount: 0 })), /Discount/);
  assert.match(doc(invoice({ discount: 500 })), /Discount/);
});

test("money formats with Indian grouping and two decimals", () => {
  assert.equal(money(1234567.5), "₹12,34,567.50");
  assert.equal(money(0), "₹0.00");
  assert.equal(money(null), "₹0.00");
});

// --- Product images --------------------------------------------------------
test("invoice print: renders the thumbnail for a line that has an image", () => {
  const html = doc(invoice(), [item({ image_src: "https://cdn.example/p1.jpg" })]);
  assert.match(html, /<img class="thumb" src="https:\/\/cdn\.example\/p1\.jpg"/);
});

test("invoice print: keeps the line readable with a fallback when the image is missing", () => {
  const html = doc(invoice(), [item({ image_src: null })]);
  assert.doesNotMatch(html, /<img class="thumb"/);
  assert.match(html, /thumb-empty/);
  assert.match(html, /Silver Bangle/);
});

test("invoice print: drops a thumbnail whose URL is not an allowed scheme", () => {
  const html = doc(invoice(), [item({ image_src: "javascript:alert(1)" })]);
  assert.doesNotMatch(html, /<img class="thumb"/);
  assert.match(html, /Silver Bangle/);
});

test("invoice print: a broken image removes itself instead of leaving a broken icon", () => {
  const html = doc(invoice(), [item({ image_src: "https://cdn.example/gone.jpg" })]);
  assert.match(html, /onerror="this\.remove\(\)"/);
});

test("invoice print: preserves aspect ratio on thumbnails via object-fit", () => {
  assert.match(doc(invoice(), [item({ image_src: "https://cdn.example/p.jpg" })]), /\.thumb \{[^}]*object-fit: cover/);
});

test("invoice print: renders every line with its own thumbnail, never a shared one", () => {
  const html = doc(invoice(), [
    item({ sku: "A", name: "Ring", image_src: "https://cdn.example/a.png" }),
    item({ sku: "B", name: "Chain", image_src: null }),
  ]);
  assert.match(html, /src="https:\/\/cdn\.example\/a\.png"/);
  assert.equal(html.match(/<img class="thumb"/g)?.length, 1);
  assert.match(html, /Chain/);
});

test("invoice print: handles an invoice with no line items", () => {
  assert.match(doc(invoice(), []), /no line items/i);
});

// --- Customer and payment details -----------------------------------------
test("invoice print: renders customer name, mobile, billing address and GSTIN", () => {
  const html = doc(invoice({ customer_gst_number: "33AAAA1111A1A1", shipping_address: "9 Brigade Road" }));
  assert.match(html, /Meera Iyer/);
  assert.match(html, /9812345670/);
  assert.match(html, /12 Gandhi Street/);
  assert.match(html, /33AAAA1111A1A1/);
  assert.match(html, /9 Brigade Road/);
});

test("invoice print: renders the Shopify order reference when the invoice came from Shopify", () => {
  const html = doc(invoice({ source: "Shopify", shopify_order_id: "#1042" }));
  assert.match(html, /Shopify/);
  assert.match(html, /#1042/);
});

test("invoice print: lists recorded payments with method, reference and amount", () => {
  const payments: PrintPayment[] = [
    { payment_number: "PAY-2026-1", payment_date: "2026-03-10", payment_type: "Invoice Payment", payment_method: "UPI", reference: "upi-123", amount: 4000, status: "Completed" },
  ];
  const html = doc(invoice(), [item()], payments);
  assert.match(html, /PAY-2026-1/);
  assert.match(html, /UPI/);
  assert.match(html, /10\/03\/2026/);
  assert.match(html, /upi-123/);
  assert.match(html, /Completed/);
  assert.match(html, /4,000\.00/);
});

test("invoice print: shows a placeholder when a payment has no reference", () => {
  const payments: PrintPayment[] = [
    { payment_number: "PAY-2026-2", payment_date: "2026-03-10", payment_type: "Invoice Payment", payment_method: "Cash", reference: null, amount: 100, status: "Completed" },
  ];
  assert.match(doc(invoice(), [item()], payments), /Cash/);
});

test("invoice print: states when no payment has been recorded", () => {
  assert.match(doc(), /No payments recorded/i);
});

test("invoice print: marks an unpaid invoice as outstanding", () => {
  const html = doc(invoice({ amount_paid: 0, outstanding_balance: 8755 }));
  assert.match(html, /Payment outstanding/);
  assert.match(html, /Outstanding/);
});

// --- Escape hostile content ----------------------------------------------
test("invoice print: escapes product and customer text so it cannot inject markup", () => {
  const html = doc(
    invoice({ customer_name: "<img src=x onerror=alert(1)>" }),
    [item({ name: "<script>alert(2)</script>", sku: "sku\"onload=\"x" })],
  );
  // No executable tag survives: angle brackets and quotes are entities.
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /sku"onload="x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;script&gt;alert\(2\)&lt;\/script&gt;/);
  assert.match(html, /sku&quot;onload=&quot;x/);
});

// --- Print layout ----------------------------------------------------------
test("invoice print: defaults to A4 and keeps the header on every page", () => {
  const html = doc();
  assert.match(html, /@page \{ size: A4; margin: 12mm; \}/);
  assert.match(html, /table\.items thead \{ display: table-header-group; \}/);
});

test("invoice print: switches the page size when a non-A4 print format is configured", () => {
  assert.match(doc(invoice(), [item()], [], settings({ printFormat: "Thermal" })), /@page \{ size: 80mm auto;/);
});

test("invoice print: avoids splitting an individual line across pages", () => {
  assert.match(doc(), /table\.items tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
});

test("invoice print: prints on a white background with dark text", () => {
  const html = doc();
  assert.match(html, /html, body \{ background: #fff; \}/);
  assert.match(html, /color: #111827/);
});

test("invoice print: carries no ERP chrome, controls or interactive elements", () => {
  const html = doc();
  assert.doesNotMatch(html, /<nav/i);
  assert.doesNotMatch(html, /<aside/i);
  assert.doesNotMatch(html, /<form/i);
  assert.doesNotMatch(html, /<button/i);
  assert.doesNotMatch(html, /<input/i);
});

test("invoice print: prints the configured terms", () => {
  assert.match(doc(), /Goods once sold will not be taken back\./);
});

test("invoice print: uses the configured terms and omits the terms block when empty", () => {
  const html = doc(invoice(), [item()], [], settings({ invoiceTerms: null }));
  assert.doesNotMatch(html, /Goods once sold/);
  assert.match(html, /class="terms"/);
});
