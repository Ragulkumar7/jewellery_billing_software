/**
 * Shared ERP document print kit.
 *
 * WHY THIS MODULE: every transaction document (sales invoice, sales order,
 * purchase order, purchase invoice, sales return, purchase return) needs the
 * same chrome — company header, party block, line-item table with product
 * thumbnails, totals block, notes, terms, page numbering and a print
 * stylesheet. Before this module each document would carry its own ~380-line
 * copy of that CSS, and the copies drift (the invoice alone already had a
 * `position: fixed` regression, a 7%-wide thumbnail column and an 11MB PDF).
 * This module is the single source of truth for the shared parts.
 *
 * AUTHORITY RULES (enforced by review, do not relax):
 *   * NO ARITHMETIC. This module formats values that finance/pricing services
 *     already computed and persisted. It never recomputes tax, discount
 *     allocation, rounding, totals or weights. A caller that wants a derived
 *     number must pass it in as a stored column.
 *   * COMPANY IDENTITY comes from the `settings` table only. Nothing is
 *     hardcoded; when `business_name` is unconfigured the header renders
 *     without a name rather than inventing one. The bundled logo fallback
 *     (BRAND_LOGO_PATH) writes nothing to the database.
 *   * MEDIA PASSES AN ALLOWLIST. `safeMediaUrl` rejects `javascript:`,
 *     `data:`, protocol-relative and control-character-obfuscated URLs, and
 *     `printSizedThumb` only ever appends a transform to a verified host.
 *   * No app chrome: the rendered document must never contain nav, aside,
 *     button, form or input elements.
 *
 * DOCUMENT-SPECIFIC FIELDS ARE NOT ALLOWED HERE. The line table is column
 * driven so a purchase order never renders sales-only fields such as purity
 * percentages or GST rate. Each document declares its own columns.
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

/** Escapes every interpolated value. All rendering goes through this. */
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

/** Formats a stored quantity without inventing decimals. */
export function qty(value: unknown): string {
  // `Number(null)` and `Number("")` are both 0, which would render a missing quantity as a real zero.
  if (value === null || value === undefined || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-IN", { maximumFractionDigits: 3 });
}

/**
 * Renders a stored ISO date (YYYY-MM-DD) using the configured date format.
 * Deliberately does NOT go through `new Date(...)`: document dates are `date`
 * columns and JS Date parsing would shift them by a day in negative UTC
 * offsets. Splitting the ISO text keeps the printed date identical to the
 * stored date.
 */
export function formatDocDate(iso: unknown, format: string): string {
  const text = String(iso ?? "").trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (!match) return text;
  const [, year, month, day] = match;
  if (format === "YYYY-MM-DD") return `${year}-${month}-${day}`;
  if (format === "MM/DD/YYYY") return `${month}/${day}/${year}`;
  // DD/MM/YYYY is the seeded default and the fallback.
  return `${day}/${month}/${year}`;
}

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

/**
 * A 10mm printed thumbnail must not embed the full original bitmap: doing so
 * printed a 2-line invoice to an 11MB PDF. The hostname allowlist is a safety
 * boundary — never append a transform to a host that has not been verified.
 */
export function printSizedThumb(url: string): string {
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

export const PRINT_SETTING_KEYS = [
  "business_name",
  "business_logo",
  "business_address",
  "business_contact",
  "business_gst_number",
  "invoice_terms",
  "invoice_date_format",
  "invoice_print_format",
];

export type SettingRow = { setting_key: string; setting_value: unknown };

export function readPrintSettings(rows: SettingRow[]): PrintSettings {
  const read = (key: string): string | null => {
    const row = rows.find((candidate) => candidate.setting_key === key);
    if (!row) return null;
    const raw = row.setting_value;
    // setting_value is jsonb wrapped as {"value": ...}; a bare scalar is also accepted.
    const value = raw && typeof raw === "object" && "value" in (raw as Record<string, unknown>)
      ? (raw as Record<string, unknown>).value
      : raw;
    if (value === null || value === undefined) return null;
    const text = String(value).trim();
    return text ? text : null;
  };
  return {
    businessName: read("business_name"),
    businessLogo: read("business_logo"),
    businessAddress: read("business_address"),
    businessContact: read("business_contact"),
    businessGstNumber: read("business_gst_number"),
    invoiceTerms: read("invoice_terms"),
    dateFormat: read("invoice_date_format") ?? "DD/MM/YYYY",
    printFormat: read("invoice_print_format") ?? "A4",
  };
}

export function logoBounds(printFormat: string): string {
  // The mark is a landscape bitmap (~1.85:1), so only one of the two bounds
  // ever binds. object-fit: contain then keeps that ratio intact — the logo can
  // never be stretched by a mismatched box. The thermal roll is far narrower
  // than A4, so it gets a smaller bound and cannot dominate the slip.
  return printFormat === "Thermal" ? "max-width:16mm;max-height:10mm" : "max-width:28mm;max-height:18mm";
}

/**
 * Company identity header. Renders a configured logo, else the bundled mark,
 * with a visible fallback tile if the image fails to load.
 */
export function companyHeader(settings: PrintSettings): string {
  const logo = safeMediaUrl(settings.businessLogo) ?? BRAND_LOGO_PATH;
  const logoStyle = logoBounds(settings.printFormat);
  const gstNumber = settings.businessGstNumber;
  return (
    `<div class="company">` +
    `<img class="logo" style="${esc(logoStyle)}" src="${esc(logo)}" alt="Company logo" onerror="this.hidden=true;this.nextElementSibling.hidden=false"/>` +
    `<span class="logo-fallback" hidden>Company logo unavailable</span>` +
    `<div class="company-text">` +
    (settings.businessName ? `<div class="company-name">${esc(settings.businessName)}</div>` : "") +
    (settings.businessAddress ? `<div class="line">${esc(settings.businessAddress)}</div>` : "") +
    (settings.businessContact ? `<div class="line">${esc(settings.businessContact)}</div>` : "") +
    (gstNumber ? `<div class="line">GSTIN: ${esc(gstNumber)}</div>` : "") +
    `</div></div>`
  );
}

/** A titled counterparty block (customer or supplier). */
export type PartyLine = { text: string; muted?: boolean };
export type PartyBlock = {
  label: string;
  name: string | null;
  lines: PartyLine[];
};

export function partyBlock(party: PartyBlock): string {
  return (
    `<div class="party"><div class="party-label">${esc(party.label)}</div>` +
    (party.name ? `<div class="party-name">${esc(party.name)}</div>` : "") +
    party.lines
      .filter((line) => line && String(line.text).trim())
      .map((line) => `<div class="line${line.muted ? " muted" : ""}">${esc(line.text)}</div>`)
      .join("") +
    `</div>`
  );
}

/** A titled document-meta block (document number, date, status, ...). */
export type MetaRow = { label: string; value: string | null };

export function metaBlock(title: string, rows: MetaRow[]): string {
  return (
    `<div class="meta">` +
    `<div class="meta-title">${esc(title)}</div>` +
    rows
      .filter((row) => row.value !== null && row.value !== "")
      .map((row) => `<div class="meta-row"><span>${esc(row.label)}</span><strong>${esc(row.value)}</strong></div>`)
      .join("") +
    `</div>`
  );
}

export type DocColumn<Row = DocLineRow> = {
  /** Column heading. Empty string renders an intentionally blank cell (thumb). */
  header: string;
  /** `colgroup` width for this column. Omit to let the remaining space flex. */
  width?: string;
  /** `num` right-aligns and prevents wrapping. */
  align?: "num";
  /** Renders the product thumbnail cell instead of a value. */
  thumb?: boolean;
  /** Extra class on each `td` for this column (e.g. "desc"). */
  cellClass?: string;
  /** Builds the cell body from the row. Must escape its own output. */
  cell: (row: Row) => string;
};

/** The minimum a document row must provide to the shared line table. */
export type DocLineRow = {
  name: string;
  sku: string | null;
  image_src?: string | null;
};

function thumbCell(imageSrc: string | null): string {
  const src = safeMediaUrl(imageSrc);
  return src
    ? `<img class="thumb" src="${esc(printSizedThumb(src))}" alt="" onerror="this.hidden=true;this.nextElementSibling.hidden=false"/><span class="thumb-empty" hidden aria-hidden="true">&#8212;</span>`
    : '<span class="thumb-empty" aria-hidden="true">&#8212;</span>';
}

export function thumbColumn<Row extends DocLineRow>(): DocColumn<Row> {
  return { header: "", width: "14mm", thumb: true, cell: () => "" };
}

/** The SKU span must stay INSIDE the `desc` cell: the stylesheet targets `.desc .sub` as a descendant. */
export function descriptionColumn<Row extends DocLineRow>(header = "Item"): DocColumn<Row> {
  return {
    header,
    cellClass: "desc",
    cell: (row) => esc(row.name) + (row.sku ? `<span class="sub">${esc(row.sku)}</span>` : ""),
  };
}

export function textColumn<Row extends DocLineRow>(
  header: string,
  width: string,
  read: (row: Row) => string,
): DocColumn<Row> {
  return { header, width, align: "num", cell: (row) => esc(read(row)) };
}

function cellAttrs(column: DocColumn<never>): string {
  const classes = [column.cellClass, column.align ? "num" : null].filter(Boolean);
  return classes.length ? ` class="${classes.join(" ")}"` : "";
}

/**
 * Column-driven line-item table.
 *
 * `rows` are rendered through each column's `cell` builder, so a document can
 * never accidentally print a field it does not own (e.g. a purchase order
 * printing purity or GST rate). `emptyText` is shown when there are no rows.
 */
export function lineTable<Row extends DocLineRow>(
  columns: DocColumn<Row>[],
  rows: Row[],
  emptyText: string,
): string {
  const colgroup =
    "<colgroup>" +
    columns.map((c) => (c.width ? `<col style="width:${esc(c.width)}"/>` : "<col/>")).join("") +
    "</colgroup>";
  const head =
    "<thead><tr>" +
    columns
      .map((c) => `<th${c.thumb ? ' class="thumb-cell"' : c.align ? ' class="num"' : ""}>${esc(c.header)}</th>`)
      .join("") +
    "</tr></thead>";
  const body =
    rows.length === 0
      ? `<tr><td colspan="${columns.length}" class="empty">${esc(emptyText)}</td></tr>`
      : rows
          .map(
            (row) =>
              "<tr>" +
              columns
                .map((c) =>
                  c.thumb
                    ? `<td class="thumb-cell">${thumbCell(row.image_src ?? null)}</td>`
                    : `<td${cellAttrs(c)}>${c.cell(row)}</td>`,
                )
                .join("") +
              "</tr>",
          )
          .join("");
  return `<table class="items">${colgroup}${head}<tbody>${body}</tbody></table>`;
}

export type PaymentLine = {
  payment_number: string;
  payment_date: string;
  payment_method: string;
  reference: string | null;
  status: string;
  amount: number | string;
};

const PAYMENT_COLGROUP =
  '<colgroup><col style="width:16%"/><col style="width:12%"/><col style="width:12%"/><col style="width:32%"/><col style="width:14%"/><col style="width:14%"/></colgroup>';

export function paymentsBlock(rows: PaymentLine[], dateFormat: string, emptyText: string): string {
  const body =
    rows.length === 0
      ? `<tr><td colspan="6" class="empty">${esc(emptyText)}</td></tr>`
      : rows
          .map(
            (payment) =>
              "<tr>" +
              `<td>${esc(payment.payment_number)}</td>` +
              `<td class="num">${esc(formatDocDate(payment.payment_date, dateFormat))}</td>` +
              `<td>${esc(payment.payment_method)}</td>` +
              `<td>${esc(payment.reference ?? "—")}</td>` +
              `<td>${esc(payment.status)}</td>` +
              `<td class="num">${esc(money(payment.amount))}</td>` +
              "</tr>",
          )
          .join("");
  return (
    `<div class="block"><div class="block-label">Payments</div>` +
    `<table class="payments">${PAYMENT_COLGROUP}` +
    `<thead><tr><th>Payment</th><th class="num">Date</th><th>Method</th><th>Reference</th><th>Status</th><th class="num">Amount</th></tr></thead>` +
    `<tbody>${body}</tbody></table></div>`
  );
}

/** One totals row. `grand`/`due` are styling hooks, not calculations. */
export type TotalRow = { label: string; value: string; style?: "grand" | "due" };

export function totalsBlock(label: string, rows: TotalRow[]): string {
  const table =
    '<table class="totals">' +
    rows
      .map(
        (row) =>
          `<tr${row.style ? ` class="${row.style}"` : ""}><td>${esc(row.label)}</td><td>${esc(row.value)}</td></tr>`,
      )
      .join("") +
    "</table>";
  return `<div class="block totals-block block-keep"><div class="block-label">${esc(label)}</div>${table}</div>`;
}

/** Free-text notes, omitted entirely when blank. */
export function notesBlock(notes: string | null | undefined, label = "Notes"): string {
  const text = String(notes ?? "").trim();
  if (!text) return "";
  return `<div class="notes"><span class="notes-label">${esc(label)}:</span> ${esc(text)}</div>`;
}

/** Footer line: settlement note and/or configured terms. Omitted when blank. */
export function termsBlock(text: string | null | undefined): string {
  const value = String(text ?? "").trim();
  if (!value) return "";
  return `<div class="terms">${esc(value)}</div>`;
}

/**
 * Repeating page-number footer.
 *
 * Uses a `tfoot` with `display: table-footer-group` rather than a
 * `position: fixed` element: a fixed box is painted on the first page only in
 * several engines, gets captured once in some PDF pipelines, and the invoice
 * test suite explicitly forbids `position: fixed`. A table footer group
 * repeats on every page without it.
 */
function pageFooter(): string {
  return (
    '<table class="pagefoot"><tfoot><tr><td></td></tr></tfoot></table>'
  );
}

/**
 * The shared print stylesheet. Single source of truth: `.thumb` and
 * `.thumb-empty` are each declared exactly once here, and the invoice test
 * suite asserts that count.
 */
export const DOCUMENT_CSS = `  * { box-sizing: border-box; }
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
  table.pagefoot { width: 100%; border-collapse: collapse; }
  table.pagefoot tfoot { display: table-footer-group; }
  table.pagefoot td { font-size: 8px; color: #9ca3af; text-align: center; padding-top: 2mm; }
  table.pagefoot td::after { content: "Page " counter(page) " of " counter(pages); }
  @media print { .doc { max-width: none; } .block { margin-top: 4mm; } }`;

/** The `@page` rule for the configured paper size. */
export function pageRule(printFormat: string): string {
  return `@page { size: ${printFormat === "Thermal" ? "80mm auto" : "A4"}; margin: 12mm; }`;
}

/**
 * Assembles the complete standalone document. Pure: sections in, HTML out.
 * `body` is document-specific markup built from the shared components.
 */
export function documentShell(title: string, settings: PrintSettings, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${esc(title)}</title>
<style>
  ${pageRule(settings.printFormat)}
${DOCUMENT_CSS}
</style>
</head>
<body>
<div class="doc">
${body}
${pageFooter()}
</div>
</body>
</html>`;
}

/**
 * The single assembly path every transaction document goes through. A document
 * declares its own title, party, meta rows, columns and totals; the kit owns
 * the order they appear in and all escaping.
 */
export type DocumentPlan<Row extends DocLineRow> = {
  title: string;
  docTitle: string;
  party: PartyBlock;
  meta: MetaRow[];
  columns: DocColumn<Row>[];
  rows: Row[];
  emptyText: string;
  afterItems?: string;
  notes?: string | null;
  totals?: TotalRow[];
  terms?: string | null;
};

export function composeDocument<Row extends DocLineRow>(plan: DocumentPlan<Row>, settings: PrintSettings): string {
  const body =
    `<div class="header">${companyHeader(settings)}${metaBlock(plan.docTitle, plan.meta)}</div>` +
    `<div class="parties">${partyBlock(plan.party)}<div></div></div>` +
    lineTable(plan.columns, plan.rows, plan.emptyText) +
    (plan.afterItems ?? "") +
    notesBlock(plan.notes ?? null) +
    (plan.totals ? totalsBlock("Totals", plan.totals) : "") +
    (plan.terms ? termsBlock(plan.terms) : "");
  return documentShell(plan.title, settings, body);
}
