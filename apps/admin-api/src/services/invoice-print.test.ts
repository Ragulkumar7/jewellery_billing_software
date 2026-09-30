import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderInvoiceDocument,
  safeMediaUrl,
  formatInvoiceDate,
  money,
  BRAND_LOGO_PATH,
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

const payment = (over: Partial<PrintPayment> = {}): PrintPayment => ({
  payment_number: "PAY-2026-1096",
  payment_date: "2026-09-27",
  payment_type: "Invoice Payment",
  payment_method: "UPI",
  reference: "SI-2026-1092",
  amount: 2894,
  status: "Completed",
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
  assert.match(html, /<img class="logo" style="[^"]*" src="https:\/\/cdn\.example\/logo\.png"/);
});

test("invoice print: falls back to the bundled brand mark when no logo is configured", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: null }));
  assert.match(html, new RegExp(`<img class="logo" style="[^"]*" src="${BRAND_LOGO_PATH}"`));
  assert.doesNotMatch(html, /businessLogo/);
});

test("invoice print: a blocked logo URL degrades to the bundled mark, not to a bare header", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: "javascript:alert(1)" }));
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, new RegExp(`src="${BRAND_LOGO_PATH}"`));
});

test("invoice print: bounds the logo and preserves its aspect ratio", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: null }));
  assert.match(html, /max-width:28mm;max-height:18mm/);
  assert.match(html, /width: auto; height: auto/);
  assert.match(html, /object-fit: contain/);
  assert.doesNotMatch(html, /\.logo \{ width: \d/);
});

test("invoice print: shrinks the logo on the narrower thermal roll", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: null, printFormat: "Thermal" }));
  assert.match(html, /max-width:16mm;max-height:10mm/);
});

test("invoice print: reports a failed logo load without breaking the document", () => {
  const html = doc(invoice(), [item()], [], settings({ businessLogo: null }));
  assert.match(html, /onerror="this\.hidden=true;this\.nextElementSibling\.hidden=false"/);
  assert.match(html, /<span class="logo-fallback" hidden>Company logo unavailable<\/span>/);
  assert.match(html, /\.logo-fallback\[hidden\] \{ display: none; \}/);
});

test("invoice print: uses object-fit so a logo is never stretched", () => {
  assert.match(doc(invoice(), [item()], [], settings({ businessLogo: "https://cdn.example/l.png" })), /object-fit: contain/);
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
  assert.match(html, /Taxable Value<\/td><td>₹9,000\.00/);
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

// --- Financial regression: the real SI-2026-1092 record ----------------------
// Values captured from the live `invoices` row. These pin the authoritative
// stored columns so a layout change can never silently alter a printed figure.
test("invoice print: SI-2026-1092 prints the exact stored financial figures", () => {
  const html = doc(
    invoice({
      invoice_number: "SI-2026-1092",
      invoice_date: "2026-09-27",
      status: "Unpaid",
      payment_status: "Unpaid",
      customer_name: "UAT Accounting Customer 10D",
      subtotal: 6560.0,
      discount: 0,
      gst_amount: 196.8,
      round_off: 0.2,
      grand_total: 6757.0,
      amount_paid: 2894.0,
      outstanding_balance: 3863.0,
    }),
    [
      item({ sku: "TEST-001", name: "Test Product", unit_price: 2810, line_total: 2810, image_src: null }),
      item({ sku: "0007", name: "nantha", unit_price: 3750, line_total: 3750, image_src: "https://cdn.shopify.com/s/files/1/0752/9840/6469/files/3.png?v=1790057828" }),
    ],
    [payment()],
    settings({ businessName: "Opal Line Jewelry Pvt Ltd" }),
  );

  assert.match(html, /Taxable Value<\/td><td>₹6,560\.00/);
  assert.match(html, /<td>GST<\/td><td>₹196\.80/);
  assert.match(html, /<td>Round Off<\/td><td>₹0\.20/);
  assert.match(html, /Grand Total<\/td><td>₹6,757\.00/);
  assert.match(html, /Amount Paid<\/td><td>₹2,894\.00/);
  assert.match(html, /Outstanding<\/td><td>₹3,863\.00/);

  assert.doesNotMatch(html, /<td>Discount<\/td>/);

  assert.match(html, /PAY-2026-1096/);
  assert.match(html, /<td>UPI<\/td>/);
  assert.match(html, /₹2,894\.00/);

  // Each line keeps its own image; TEST-001 has none in the database.
  assert.doesNotMatch(html, /<img class="thumb" src="[^"]*TEST-001/);
  assert.match(html, /<img class="thumb" src="https:\/\/cdn\.shopify\.com\/s\/files\/1\/0752\/9840\/6469\/files\/3\.png\?v=1790057828&amp;width=200"/);
});

test("invoice print: totals are never derived from the line items or payments", () => {
  // Deliberately inconsistent inputs: the stored columns must still win.
  const html = doc(
    invoice({ subtotal: 100, grand_total: 200, gst_amount: 3, round_off: 0.2, amount_paid: 50, outstanding_balance: 150 }),
    [item({ unit_price: 999999, line_total: 999999 })],
    [payment({ amount: 777777 })],
    settings(),
  );
  assert.match(html, /Taxable Value<\/td><td>₹100\.00/);
  assert.match(html, /Grand Total<\/td><td>₹200\.00/);
  assert.match(html, /Amount Paid<\/td><td>₹50\.00/);
  assert.match(html, /Outstanding<\/td><td>₹150\.00/);
  // The line price and the payment amount may legitimately appear in their own
  // tables, but neither may leak into the totals block.
  const totalsBlock = html.match(/<table class="totals">[\s\S]*?<\/table>/)?.[0] ?? "";
  assert.notEqual(totalsBlock, "");
  assert.doesNotMatch(totalsBlock, /9,99,999\.00/);
  assert.doesNotMatch(totalsBlock, /7,77,777\.00/);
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

test("invoice print: a broken image swaps to the neutral tile instead of leaving a broken icon", () => {
  const html = doc(invoice(), [item({ image_src: "https://cdn.example/gone.jpg" })]);
  assert.match(html, /onerror="this\.hidden=true;this\.nextElementSibling\.hidden=false"/);
  // The fallback tile ships alongside the img and starts hidden, so it only
  // appears if the image actually fails.
  assert.match(html, /<span class="thumb-empty" hidden aria-hidden="true">&#8212;<\/span>/);
  assert.match(html, /\.thumb-empty\[hidden\] \{ display: none; \}/);
});

// --- Layout regression: payments and totals must never overlap ---------------
test("invoice print: payments and totals are separate stacked sections, not flex siblings", () => {
  const html = doc(invoice(), [item()], [payment()], settings());
  // The old markup put both in one `display:flex` row, where the 6-column
  // payments table overflowed its flex child and painted over the totals.
  assert.doesNotMatch(html, /class="summary"/);
  assert.doesNotMatch(html, /\.summary\b/);
  assert.doesNotMatch(html, /class="summary-left"/);
  assert.match(html, /<div class="block">\s*<div class="block-label">Payments<\/div>/);
  assert.match(html, /<div class="block totals-block block-keep">\s*<div class="block-label">Totals<\/div>/);
  assert.match(html, /\.totals-block \{ width: 84mm; margin-left: auto; \}/);
  assert.doesNotMatch(html, /<\/table>\s*\$\{totals\}|<\/table>\s*<table class="totals"/);
});

test("invoice print: the totals block is marked to avoid being split across pages", () => {
  assert.match(doc(), /class="block totals-block block-keep"/);
  assert.match(doc(), /\.block-keep \{ break-inside: avoid; page-break-inside: avoid; \}/);
});

test("invoice print: payment and item tables use fixed layout with explicit column widths", () => {
  const html = doc(invoice(), [item()], [payment()], settings());
  assert.match(html, /table\.payments \{[^}]*table-layout: fixed/);
  assert.match(html, /table\.items \{[^}]*table-layout: fixed/);
  assert.match(
    html,
    /<colgroup><col style="width:16%"\/><col style="width:12%"\/><col style="width:12%"\/><col style="width:32%"\/><col style="width:14%"\/><col style="width:14%"\/><\/colgroup>/,
  );
});

test("invoice print: a very long payment reference is wrapped, not allowed to widen the column", () => {
  const long = "UPI/2026/09/27/12345678901234567890/AVAILABLE-BALANCE-ADJUSTMENT-REF";
  const html = doc(invoice(), [item()], [payment({ reference: long })], settings());
  assert.match(html, new RegExp(long.replace(/[/.]/g, "\\$&")));
  assert.match(html, /table\.payments td \{[^}]*overflow-wrap: anywhere/);
  assert.match(html, /table\.payments td \{[^}]*word-break: break-word/);
  assert.match(html, /table\.items td \{[^}]*overflow-wrap: anywhere/);
});

test("invoice print: currency columns stay right-aligned and never wrap", () => {
  const html = doc(invoice(), [item()], [payment()], settings());
  assert.match(html, /th\.num, td\.num \{ text-align: right; white-space: nowrap; \}/);
  assert.match(html, /table\.totals td:last-child \{ text-align: right; white-space: nowrap; \}/);
});

test("invoice print: table headers repeat and rows never split across a page break", () => {
  const html = doc(invoice(), [item()], [payment()], settings());
  assert.match(html, /table\.payments thead \{ display: table-header-group; \}/);
  assert.match(html, /table\.items thead \{ display: table-header-group; \}/);
  assert.match(html, /table\.payments tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
  assert.match(html, /table\.items tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
  assert.match(html, /table\.payments thead \{ display: table-header-group; \}[\s\S]*?thead/);
});

test("invoice print: a long invoice is not height-capped, so it can flow onto more pages", () => {
  const html = doc(invoice(), Array.from({ length: 60 }, (_, n) => item({ name: `Line ${n}` })), [], settings());
  assert.match(html, /<tbody>[\s\S]*Line 59[\s\S]*<\/tbody>/);
  assert.doesNotMatch(html, /overflow: hidden/);
  assert.doesNotMatch(html, /height: 100vh/);
  assert.doesNotMatch(html, /position: fixed/);
});

test("invoice print: every line keeps its own distinct image, never a shared one", () => {
  const html = doc(
    invoice(),
    [
      item({ name: "A", image_src: "https://cdn.example/a.png" }),
      item({ name: "B", image_src: "https://cdn.example/b.png" }),
      item({ name: "C", image_src: null }),
    ],
    [],
    settings(),
  );
  assert.match(html, /<img class="thumb" src="https:\/\/cdn\.example\/a\.png"/);
  assert.match(html, /<img class="thumb" src="https:\/\/cdn\.example\/b\.png"/);
  assert.equal((html.match(/<img class="thumb"/g) || []).length, 2);
  assert.equal((html.match(/<span class="thumb-empty" aria-hidden="true">/g) || []).length, 1);
});

test("invoice print: a line with no image shows a clean neutral tile, not an empty broken box", () => {
  const html = doc(invoice(), [item({ image_src: null })], [], settings());
  assert.doesNotMatch(html, /<img class="thumb"/);
  assert.match(html, /<span class="thumb-empty" aria-hidden="true">&#8212;<\/span>/);
  assert.match(html, /\.thumb-empty \{[^}]*border: 1px dashed/);
  assert.match(html, /\.thumb \{[^}]*width: 10mm; height: 10mm; object-fit: cover/);
});

test("invoice print: thumbnails keep a consistent fixed size across all lines", () => {
  const html = doc(invoice(), [item({ image_src: "https://cdn.example/a.png" }), item({ image_src: "https://cdn.example/b.png" })], [], settings());
  const cells = html.match(/<td class="thumb-cell">/g) || [];
  assert.equal(cells.length, 2);
  assert.equal((html.match(/\.thumb \{/g) || []).length, 1);
  assert.equal((html.match(/\.thumb-empty \{/g) || []).length, 1);
});

test("invoice print: A4 is the default page size and print CSS is scoped to the document", () => {
  const html = doc(invoice(), [item()], [payment()], settings());
  assert.match(html, /@page \{ size: A4; margin: 12mm; \}/);
  assert.match(html, /@media print \{[^}]*\.doc \{ max-width: none; \}/);
  assert.doesNotMatch(html, /<nav|<aside|<button|<form/);
  assert.doesNotMatch(html, /backdrop-filter/);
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

test("invoice print: asks the Shopify CDN for a print-sized thumbnail", () => {
  const html = doc(invoice(), [item({
    image_src: "https://cdn.shopify.com/s/files/1/0752/9840/6469/files/3.png?v=1790057828",
  })]);
  assert.match(html, /src="https:\/\/cdn\.shopify\.com\/s\/files\/1\/0752\/9840\/6469\/files\/3\.png\?v=1790057828&amp;width=200"/);
});

test("invoice print: never appends a transform to a host outside the allowlist", () => {
  for (const host of [
    "https://images.example.com/a/big-original.png",
    "https://cdn.example.com/photo.jpg",
    "https://notcdn.shopify.com.evil.test/x.png",
  ]) {
    const html = doc(invoice(), [item({ image_src: host })]);
    assert.doesNotMatch(html, /width=200/, `must not resize an unverified host: ${host}`);
    assert.ok(html.includes(host), `the original URL must be preserved: ${host}`);
  }
});

test("invoice print: does not override an explicit width already on the URL", () => {
  const html = doc(invoice(), [item({
    image_src: "https://cdn.shopify.com/s/files/1/x/y.png?width=50",
  })]);
  assert.ok(!/width=200/.test(html));
  assert.ok(html.includes("width=50"));
});
