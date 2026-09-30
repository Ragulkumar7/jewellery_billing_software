/**
 * Invoice print document renderer.
 *
 * WHY A SEPARATE MODULE: the print route needs a large, self-contained HTML
 * + CSS document. Keeping it out of the Express route file keeps the route
 * readable and makes the renderer a PURE function of already-authorized
 * rows, so it can be tested without a database.
 *
 * AUTHORITY RULES (enforced by review, do not relax):
 *   * Every number rendered here comes from a persisted column that the
 *     finance/pricing services already computed (invoices.subtotal,
 *     .discount, .gst_amount, .round_off, .grand_total, .amount_paid,
 *     .outstanding_balance, invoice_items.*). This module performs NO
 *     arithmetic on money and NO recomputation of tax, discount allocation
 *     or rounding. It only formats numbers that were stored.
 *   * Company identity comes from the `settings` table (single existing
 *     company-settings system). Nothing is hardcoded: if business_name is
 *     unconfigured the header renders without a name rather than inventing
 *     one. The header LOGO is the single deliberate exception to "nothing is
 *     hardcoded": a configured `business_logo` wins, and when it is null the
 *     renderer falls back to the bundled static mark in
 *     `apps/billing-web/public/brand/WTG.webp` (see BRAND_LOGO_PATH). That
 *     fallback writes nothing to the database and adds no upload path.
 *   * Product thumbnails come from product_media position 0 (the
 *     authoritative media source), falling back to products.image_url, and
 *     only for the exact invoice line's product_id.
 */

/**
 * Bundled brand mark, shipped as a static public asset of the billing web app
 * (Vite copies `public/` verbatim into the build output).
 *
 * ROOT-RELATIVE ON PURPOSE: the print document is fetched from the API as text
 * and written into a popup that lives on the billing-web origin, so a
 * root-relative path resolves against the origin that actually serves this
 * file — not against the API host.
 */
export const BRAND_LOGO_PATH = "/brand/WTG.webp";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function esc(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

/** Formats a stored money column as Indian-grouped rupees. No arithmetic. */
export function money(value: unknown): string {
  const n = Number(value);
  return `₹${(Number.isFinite(n) ? n : 0).toLocaleString("en-IN", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
}

/** Formats a stored weight (grams). No arithmetic. */
export function grams(value: unknown): string {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return "—";
  return `${n.toLocaleString("en-IN", { maximumFractionDigits: 3 })} g`;
}

/**
 * Renders a stored ISO date (YYYY-MM-DD) using the configured date format.
 * Deliberately does NOT go through `new Date(...)`: the invoice date is a
 * `date` column and JS Date parsing would shift it by a day in negative
 * UTC offsets. Splitting the ISO text keeps the printed date identical to
 * the stored date.
 */
export function formatInvoiceDate(iso: unknown, format: string): string {
  const text = String(iso ?? "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return text;
  const [, year, month, day] = match;
  if (format === "YYYY-MM-DD") return `${year}-${month}-${day}`;
  if (format === "MM/DD/YYYY") return `${month}/${day}/${year}`;
  // DD/MM/YYYY is the seeded default and the fallback.
  return `${day}/${month}/${year}`;
}

export type PrintSettings = {
  businessName: string | null;
  businessLogo: string | null;
  businessAddress: string | null;
  businessContact: string | null;
  businessGstNumber: string | null;
  invoiceTerms: string | null;
  dateFormat: string;
  printFormat: string;
};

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

/**
 * URL allowlist for logo/media. Only absolute http(s) and root-relative paths
 * are accepted, so a tampered settings or product row cannot smuggle
 * `javascript:`/`data:` into the rendered document. Control characters are
 * stripped first so "java\0script:" cannot bypass the scheme test.
 */
export function safeMediaUrl(raw: unknown): string | null {
  const value = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith("//")) return null;
  if (value.startsWith("/")) return value;
  return null;
}

// A 10mm printed thumbnail must not embed the full original bitmap: doing so
// printed a 2-line invoice to an 11MB PDF. The hostname allowlist is a safety
// boundary — never append a transform to a host that has not been verified.
function printSizedThumb(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "cdn.shopify.com") return url;
    if (parsed.searchParams.has("width")) return url;
    parsed.searchParams.set("width", "200");
    return parsed.toString();
  } catch {
    return url;
  }
}

function lineItems(items: PrintItem[]): string {
  if (items.length === 0) {
    return '<tr><td colspan="8" class="empty">This invoice has no line items.</td></tr>';
  }
  return items
    .map((item) => {
      const src = safeMediaUrl(item.image_src);
      const thumb = src
        ? `<img class="thumb" src="${esc(printSizedThumb(src))}" alt="" onerror="this.hidden=true;this.nextElementSibling.hidden=false"/><span class="thumb-empty" hidden aria-hidden="true">&#8212;</span>`
        : '<span class="thumb-empty" aria-hidden="true">&#8212;</span>';
      return (
        "<tr>" +
        `<td class="thumb-cell">${thumb}</td>` +
        `<td class="desc">${esc(item.name)}` +
        (item.sku ? `<span class="sub">${esc(item.sku)}</span>` : "") +
        "</td>" +
        `<td class="num">${esc(item.purity ?? "—")}</td>` +
        `<td class="num">${esc(grams(item.net_weight))}</td>` +
        `<td class="num">${esc(Number(item.quantity))}</td>` +
        `<td class="num">${esc(money(item.unit_price))}</td>` +
        `<td class="num">${esc(money(item.line_total))}</td>` +
        `<td class="num">${esc(String(Number(item.gst_rate ?? 0)))}%</td>` +
        "</tr>"
      );
    })
    .join("");
}

function paymentRows(payments: PrintPayment[], dateFormat: string): string {
  if (payments.length === 0) {
    return '<tr><td colspan="6" class="empty">No payments recorded against this invoice.</td></tr>';
  }
  return payments
    .map(
      (payment) =>
        "<tr>" +
        `<td>${esc(payment.payment_number)}</td>` +
        `<td class="num">${esc(formatInvoiceDate(payment.payment_date, dateFormat))}</td>` +
        `<td>${esc(payment.payment_method)}</td>` +
        `<td>${esc(payment.reference ?? "—")}</td>` +
        `<td>${esc(payment.status)}</td>` +
        `<td class="num">${esc(money(payment.amount))}</td>` +
        "</tr>",
    )
    .join("");
}

function logoBounds(printFormat: string): string {
  // The mark is a 1599x866 landscape bitmap (~1.85:1), so only one of the two
  // bounds ever binds. object-fit: contain then keeps that ratio intact — the
  // logo can never be stretched by a mismatched box. The thermal roll is far
  // narrower than A4, so it gets a smaller bound and cannot dominate the slip.
  return printFormat === "Thermal" ? "max-width:16mm;max-height:10mm" : "max-width:28mm;max-height:18mm";
}

/** Builds the complete, standalone, A4 print document. Pure: rows in, HTML out. */
export function renderInvoiceDocument(
  invoice: PrintInvoice,
  items: PrintItem[],
  payments: PrintPayment[],
  settings: PrintSettings,
): string {
  const logo = safeMediaUrl(settings.businessLogo) ?? BRAND_LOGO_PATH;
  const logoStyle = logoBounds(settings.printFormat);
  const invoiceDate = formatInvoiceDate(invoice.invoice_date, settings.dateFormat);
  const shipping = invoice.shipping_address;
  const gstNumber = settings.businessGstNumber;

  const companyBlock =
    `<div class="company">` +
    `<img class="logo" style="${esc(logoStyle)}" src="${esc(logo)}" alt="Company logo" onerror="this.hidden=true;this.nextElementSibling.hidden=false"/>` +
    `<span class="logo-fallback" hidden>Company logo unavailable</span>` +
    `<div class="company-text">` +
    (settings.businessName ? `<div class="company-name">${esc(settings.businessName)}</div>` : "") +
    (settings.businessAddress ? `<div class="line">${esc(settings.businessAddress)}</div>` : "") +
    (settings.businessContact ? `<div class="line">${esc(settings.businessContact)}</div>` : "") +
    (gstNumber ? `<div class="line">GSTIN: ${esc(gstNumber)}</div>` : "") +
    `</div></div>`;

  const billTo =
    `<div class="party"><div class="party-label">Bill To</div>` +
    `<div class="party-name">${esc(invoice.customer_name)}</div>` +
    (invoice.customer_mobile ? `<div class="line">${esc(invoice.customer_mobile)}</div>` : "") +
    (invoice.billing_address ? `<div class="line">${esc(invoice.billing_address)}</div>` : "") +
    (shipping ? `<div class="line muted">Ship to: ${esc(shipping)}</div>` : "") +
    (invoice.customer_gst_number ? `<div class="line">GSTIN: ${esc(invoice.customer_gst_number)}</div>` : "") +
    `</div>`;

  const meta =
    `<div class="meta">` +
    `<div class="meta-title">${esc(invoice.invoice_type || "Tax Invoice")}</div>` +
    `<div class="meta-row"><span>Invoice No.</span><strong>${esc(invoice.invoice_number)}</strong></div>` +
    `<div class="meta-row"><span>Date</span><strong>${esc(invoiceDate)}</strong></div>` +
    `<div class="meta-row"><span>Status</span><strong>${esc(invoice.status)}</strong></div>` +
    `<div class="meta-row"><span>Payment</span><strong>${esc(invoice.payment_status)}</strong></div>` +
    (invoice.source && invoice.source !== "Internal"
      ? `<div class="meta-row"><span>Source</span><strong>${esc(invoice.source)}</strong></div>`
      : "") +
    (invoice.shopify_order_id
      ? `<div class="meta-row"><span>Order</span><strong>${esc(invoice.shopify_order_id)}</strong></div>`
      : "") +
    `</div>`;

  const storedDiscount = Number(invoice.discount) || 0;
  const outstanding = Number(invoice.outstanding_balance) || 0;

  const totals =
    `<table class="totals">` +
    `<tr><td>Taxable Value</td><td>${esc(money(invoice.subtotal))}</td></tr>` +
    (storedDiscount > 0
      ? `<tr><td>Discount</td><td>−${esc(money(storedDiscount))}</td></tr>`
      : "") +
    `<tr><td>GST</td><td>${esc(money(invoice.gst_amount))}</td></tr>` +
    (Number(invoice.round_off) !== 0
      ? `<tr><td>Round Off</td><td>${esc(money(invoice.round_off))}</td></tr>`
      : "") +
    `<tr class="grand"><td>Grand Total</td><td>${esc(money(invoice.grand_total))}</td></tr>` +
    `<tr><td>Amount Paid</td><td>${esc(money(invoice.amount_paid))}</td></tr>` +
    `<tr class="due"><td>Outstanding</td><td>${esc(money(invoice.outstanding_balance))}</td></tr>` +
    `</table>`;

  const settlementNote = outstanding > 0 ? "Payment outstanding." : "Paid in full.";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Invoice ${esc(invoice.invoice_number)}</title>
<style>
  @page { size: ${settings.printFormat === "Thermal" ? "80mm auto" : "A4"}; margin: 12mm; }
  * { box-sizing: border-box; }
  html, body { background: #fff; }
  body { margin: 0; padding: 12mm; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 11px; line-height: 1.45; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .doc { max-width: 190mm; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12mm; border-bottom: 2px solid #111827; padding-bottom: 4mm; }
  .company { display: flex; align-items: center; gap: 4mm; min-width: 0; }
  .logo { max-width: 28mm; max-height: 18mm; width: auto; height: auto; object-fit: contain; object-position: left center; flex: none; }
  .logo-fallback { font-size: 9px; font-style: italic; color: #9ca3af; }
  .logo-fallback[hidden] { display: none; }
  .company-text { min-width: 0; }
  .company-name { font-size: 15px; font-weight: bold; letter-spacing: .01em; }
  .line { font-size: 10px; color: #374151; }
  .muted { color: #6b7280; }
  .meta { text-align: right; flex: none; }
  .meta-title { font-size: 15px; font-weight: bold; letter-spacing: .06em; text-transform: uppercase; margin-bottom: 2mm; }
  .meta-row { display: flex; justify-content: flex-end; gap: 4mm; font-size: 10px; color: #374151; }
  .meta-row strong { color: #111827; }
  .parties { display: flex; justify-content: space-between; gap: 8mm; margin: 5mm 0 4mm; }
  .party { min-width: 0; }
  .party-label { font-size: 9px; letter-spacing: .12em; text-transform: uppercase; color: #6b7280; font-weight: bold; }
  .party-name { font-weight: bold; font-size: 12px; margin: 1mm 0; }
  table.items { width: 100%; table-layout: fixed; border-collapse: collapse; }
  table.items thead { display: table-header-group; }
  table.items tr { break-inside: avoid; page-break-inside: avoid; }
  table.items th { background: #f3f4f6; text-align: left; font-size: 9px; letter-spacing: .06em; text-transform: uppercase; color: #374151; padding: 2mm; border-bottom: 1px solid #d1d5db; }
  table.items td { padding: 2mm; border-bottom: 1px solid #f3f4f6; vertical-align: middle; overflow-wrap: anywhere; }
  th.num, td.num { text-align: right; white-space: nowrap; }
  .thumb-cell { width: 14mm; padding-right: 1.5mm !important; }
  .thumb { display: block; width: 10mm; height: 10mm; object-fit: cover; border: 1px solid #e5e7eb; border-radius: 1mm; }
  .thumb-empty { display: flex; align-items: center; justify-content: center; width: 10mm; height: 10mm; border: 1px dashed #e5e7eb; border-radius: 1mm; background: #fafafa; color: #d1d5db; font-size: 9px; line-height: 1; }
  .thumb-empty[hidden] { display: none; }
  .desc { font-weight: bold; }
  .desc .sub { display: block; font-weight: normal; font-size: 9px; color: #6b7280; }
  td.empty { color: #6b7280; font-style: italic; text-align: center; padding: 4mm; }
  .block { margin-top: 5mm; }
  .block-label { font-size: 9px; letter-spacing: .12em; text-transform: uppercase; color: #6b7280; font-weight: bold; margin-bottom: 1.5mm; }
  .block-keep { break-inside: avoid; page-break-inside: avoid; }
  table.payments { width: 100%; table-layout: fixed; border-collapse: collapse; }
  table.payments thead { display: table-header-group; }
  table.payments tr { break-inside: avoid; page-break-inside: avoid; }
  table.payments th { background: #f3f4f6; text-align: left; font-size: 9px; letter-spacing: .06em; text-transform: uppercase; padding: 1.5mm; border-bottom: 1px solid #d1d5db; }
  table.payments td { padding: 1.5mm; border-bottom: 1px solid #f3f4f6; font-size: 10px; overflow-wrap: anywhere; word-break: break-word; }
  .totals-block { width: 84mm; margin-left: auto; }
  table.totals { width: 100%; border-collapse: collapse; }
  table.totals tr { break-inside: avoid; page-break-inside: avoid; }
  table.totals td { padding: 1.2mm 0; font-size: 11px; }
  table.totals td:last-child { text-align: right; white-space: nowrap; }
  table.totals tr.grand td { border-top: 2px solid #111827; padding-top: 2mm; font-size: 14px; font-weight: bold; }
  table.totals tr.due td { font-weight: bold; }
  .notes { margin-top: 4mm; font-size: 10px; }
  .notes-label { font-weight: bold; }
  .terms { margin-top: 4mm; border-top: 1px solid #e5e7eb; padding-top: 2mm; font-size: 9px; color: #6b7280; }
  @media print { .doc { max-width: none; } .block { margin-top: 4mm; } }
</style>
</head>
<body>
<div class="doc">
  <div class="header">${companyBlock}${meta}</div>
  <div class="parties">${billTo}<div></div></div>
  <table class="items">
    <colgroup><col style="width:14mm"/><col/><col style="width:8%"/><col style="width:11%"/><col style="width:6%"/><col style="width:13%"/><col style="width:14%"/><col style="width:8%"/></colgroup>
    <thead><tr><th class="thumb-cell"></th><th>Item</th><th class="num">Purity</th><th class="num">Net Wt</th><th class="num">Qty</th><th class="num">Unit Price</th><th class="num">Line Total</th><th class="num">GST</th></tr></thead>
    <tbody>${lineItems(items)}</tbody>
  </table>
  <div class="block">
    <div class="block-label">Payments</div>
    <table class="payments">
      <colgroup><col style="width:16%"/><col style="width:12%"/><col style="width:12%"/><col style="width:32%"/><col style="width:14%"/><col style="width:14%"/></colgroup>
      <thead><tr><th>Payment</th><th class="num">Date</th><th>Method</th><th>Reference</th><th>Status</th><th class="num">Amount</th></tr></thead>
      <tbody>${paymentRows(payments, settings.dateFormat)}</tbody>
    </table>
  </div>
  ${invoice.notes ? `<div class="notes"><span class="notes-label">Notes:</span> ${esc(invoice.notes)}</div>` : ""}
  <div class="block totals-block block-keep">
    <div class="block-label">Totals</div>
    ${totals}
  </div>
  <div class="terms">${esc(settlementNote)}${settings.invoiceTerms ? ` ${esc(settings.invoiceTerms)}` : ""}</div>
</div>
</body>
</html>`;
}
