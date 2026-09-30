import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composeDocument,
  descriptionColumn,
  DOCUMENT_CSS,
  esc,
  formatDocDate,
  grams,
  logoBounds,
  money,
  pageRule,
  printSizedThumb,
  qty,
  safeMediaUrl,
  textColumn,
  thumbColumn,
  type DocLineRow,
  type PrintSettings,
} from "./document-print.js";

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

type Row = DocLineRow & { net_weight: number; rate: number };

const row = (over: Partial<Row> = {}): Row => ({
  name: "Silver Bangle",
  sku: "SKU-1",
  image_src: null,
  net_weight: 10,
  rate: 3,
  ...over,
});

const plan = (over: Partial<Parameters<typeof composeDocument<Row>>[0]> = {}) => ({
  title: "Doc X",
  docTitle: "Test Doc",
  party: { label: "Customer", name: "Meera Iyer", lines: [{ text: "9812345670" }] },
  meta: [{ label: "No.", value: "X-1" }],
  columns: [thumbColumn<Row>(), descriptionColumn<Row>()],
  rows: [row()],
  emptyText: "Nothing here.",
  ...over,
});

test("document print: escapes every interpolated value", () => {
  assert.equal(esc('<img src=x onerror=alert(1)>'), "&lt;img src=x onerror=alert(1)&gt;");
  assert.equal(esc('a"b\'c&d'), "a&quot;b&#39;c&amp;d");
  assert.equal(esc(null), "");
});

test("document print: formats stored money as Indian-grouped rupees without arithmetic", () => {
  assert.equal(money(1234567.5), "₹12,34,567.50");
  assert.equal(money(0), "₹0.00");
  assert.equal(money(null), "₹0.00");
  assert.equal(money("82400000"), "₹8,24,00,000.00");
});

test("document print: formats weights and quantities, showing a dash for absent values", () => {
  assert.equal(grams(10.5), "10.5 g");
  assert.equal(grams(0), "—");
  assert.equal(grams(null), "—");
  assert.equal(qty(3), "3");
  assert.equal(qty(2.5), "2.5");
  assert.equal(qty(null), "—");
});

test("document print: renders a stored date identically in every format, with no timezone shift", () => {
  assert.equal(formatDocDate("2026-03-09", "DD/MM/YYYY"), "09/03/2026");
  assert.equal(formatDocDate("2026-03-09", "MM/DD/YYYY"), "03/09/2026");
  assert.equal(formatDocDate("2026-03-09", "YYYY-MM-DD"), "2026-03-09");
  assert.equal(formatDocDate("2026-01-01", "DD/MM/YYYY"), "01/01/2026");
  assert.equal(formatDocDate("not-a-date", "DD/MM/YYYY"), "not-a-date");
});

test("document print: media allowlist rejects active and obfuscated schemes", () => {
  assert.equal(safeMediaUrl("https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(safeMediaUrl("/uploads/a.png"), "/uploads/a.png");
  assert.equal(safeMediaUrl("javascript:alert(1)"), null);
  assert.equal(safeMediaUrl("data:image/png;base64,AAAA"), null);
  assert.equal(safeMediaUrl("//evil.example/a.png"), null);
  // The NUL is built at runtime so this source file never contains a raw control byte.
  assert.equal(safeMediaUrl(`java${String.fromCharCode(0)}script:alert(1)`), null);
});

test("document print: a print-sized transform is only ever added to a verified host", () => {
  assert.match(printSizedThumb("https://cdn.shopify.com/s/files/a.png?v=1"), /width=200/);
  assert.equal(printSizedThumb("https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(printSizedThumb("https://cdn.shopify.com/a.png?width=50"), "https://cdn.shopify.com/a.png?width=50");
});

test("document print: the logo box is bounded by max-width/max-height and never stretched", () => {
  assert.equal(logoBounds("A4"), "max-width:28mm;max-height:18mm");
  assert.equal(logoBounds("Thermal"), "max-width:16mm;max-height:10mm");
});

test("document print: page numbering is present on every document", () => {
  const html = composeDocument<Row>(plan(), settings());
  assert.match(html, /table\.pagefoot/);
  assert.match(html, /counter\(page\)/);
  assert.match(html, /counter\(pages\)/);
  // A repeating table-footer group, not a fixed box: a fixed element is painted
  // on the first page only by some engines and is forbidden by the invoice suite.
  assert.match(html, /table\.pagefoot tfoot \{ display: table-footer-group; \}/);
  assert.doesNotMatch(html, /position: fixed/);
});

test("document print: the shared stylesheet declares each thumbnail rule exactly once", () => {
  assert.equal((DOCUMENT_CSS.match(/\.thumb \{/g) || []).length, 1);
  assert.equal((DOCUMENT_CSS.match(/\.thumb-empty \{/g) || []).length, 1);
  assert.equal((DOCUMENT_CSS.match(/\.thumb-cell \{/g) || []).length, 1);
});

test("document print: page size follows the configured print format", () => {
  assert.equal(pageRule("A4"), "@page { size: A4; margin: 12mm; }");
  assert.equal(pageRule("Thermal"), "@page { size: 80mm auto; margin: 12mm; }");
  assert.match(composeDocument<Row>(plan(), settings({ printFormat: "Thermal" })), /size: 80mm auto/);
});

test("document print: a document renders only the columns it declares", () => {
  const html = composeDocument<Row>(
    plan({
      columns: [
        thumbColumn<Row>(),
        descriptionColumn<Row>(),
        textColumn<Row>("Net Wt", "12%", (r) => grams(r.net_weight)),
      ],
    }),
    settings(),
  );
  assert.match(html, /Net Wt/);
  // Precise header match on purpose: a bare /GST/ also matches the company "GSTIN:" line.
  assert.doesNotMatch(html, /<th[^>]*>GST<\/th>/);
  assert.doesNotMatch(html, /3%/);
  assert.equal((html.match(/<th[ >]/g) || []).length, 3);
});

test("document print: an empty document shows its own placeholder and a full-width cell", () => {
  const html = composeDocument<Row>(plan({ rows: [] }), settings());
  assert.match(html, /Nothing here\./);
  assert.match(html, /colspan="2" class="empty"/);
});

test("document print: each line keeps its own image and falls back to a neutral tile", () => {
  const html = composeDocument<Row>(
    plan({
      rows: [
        row({ sku: "A", image_src: "https://cdn.example/a.png" }),
        row({ sku: "B", image_src: "https://cdn.example/b.png" }),
        row({ sku: "C", image_src: null }),
      ],
    }),
    settings(),
  );
  assert.equal((html.match(/<img class="thumb"/g) || []).length, 2);
  assert.equal((html.match(/<span class="thumb-empty" aria-hidden="true">/g) || []).length, 1);
  assert.match(html, /onerror="this\.hidden=true;this\.nextElementSibling\.hidden=false"/);
});

test("document print: an unsafe image URL degrades to the fallback tile", () => {
  const html = composeDocument<Row>(plan({ rows: [row({ image_src: "javascript:alert(1)" })] }), settings());
  assert.doesNotMatch(html, /<img class="thumb"/);
  assert.match(html, /thumb-empty/);
});

test("document print: company identity comes from settings and is never invented", () => {
  const html = composeDocument<Row>(plan(), settings({ businessName: null }));
  assert.doesNotMatch(html, /class="company-name"/);
  assert.match(html, /92\.5 Sterling Silver Jewellery/);
  assert.match(html, /33ABCDE1234F1Z5/);
});

test("document print: the company logo falls back to the bundled mark", () => {
  const html = composeDocument<Row>(plan(), settings());
  assert.match(html, /src="\/brand\/WTG\.webp"/);
  assert.doesNotMatch(html, /businessLogo/);
});

test("document print: meta rows with no value are omitted entirely", () => {
  const html = composeDocument<Row>(
    plan({ meta: [{ label: "A", value: "1" }, { label: "B", value: null }, { label: "C", value: "" }] }),
    settings(),
  );
  assert.match(html, /<span>A<\/span>/);
  assert.doesNotMatch(html, /<span>B<\/span>/);
  assert.doesNotMatch(html, /<span>C<\/span>/);
});

test("document print: the document carries no ERP chrome or interactive elements", () => {
  const html = composeDocument<Row>(plan(), settings());
  assert.doesNotMatch(html, /<nav|<aside|<button|<form|<input/);
  assert.doesNotMatch(html, /<script/);
  assert.doesNotMatch(html, /backdrop-filter/);
});

test("document print: hostile row text is escaped in every document", () => {
  const html = composeDocument<Row>(
    plan({ rows: [row({ name: "<script>alert(1)</script>", sku: 'sku"onload="x' })] }),
    settings(),
  );
  assert.doesNotMatch(html, /<script/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /sku&quot;onload=&quot;x/);
});
