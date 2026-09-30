# Document printing

All printable business documents are rendered server-side into a single
self-contained HTML page and printed from a popup in the billing UI.

## Shared rendering kit

`apps/admin-api/src/services/document-print.ts` owns everything common to a
printable document: settings, sanitisation, quantity and money formatting, the
logo/header block, the line-item table, totals, bank details, signature block,
and the A4 print stylesheet. The five newer documents plus the original sales
invoice all build on it, so a fix to the kit reaches every document at once.

`apps/admin-api/src/services/document-print-query.ts` exports the line-item
image SQL fragment, so each document resolves the image of the product on each
line rather than a document-wide image.

## Endpoints

Every endpoint requires an authenticated bearer session. The UI fetches the HTML
with `apiText` and writes it into a popup; navigating a browser tab to the URL
instead will answer `401`, because a navigation sends no `Authorization` header.

| Document | Endpoint | Scope | Owner column |
| --- | --- | --- | --- |
| Sales invoice | `GET /api/sales/invoices/:id/print` | `sales.invoice.print` | `salesperson_id` |
| Sales order | `GET /api/sales/orders/:id/print` | `sales.order.view` | `o.created_by` |
| Purchase order | `GET /api/purchase-orders/:id/print` | `purchase.order.view` | `o.created_by` |
| Purchase invoice | `GET /api/purchase-invoices/:id/print` | `purchase.invoice.view` | `i.created_by` |
| Sales return (credit note) | `GET /api/sales/returns/:id/print` | `sales.return.view` | `r.created_by` |
| Purchase return (debit note) | `GET /api/purchase-returns/:id/print` | `purchase.return.view` | `r.created_by` |

Permissions are not created for printing. The five newer documents deliberately
reuse the existing read scope and the same owner filter as their list and detail
routes, so printing can never expose a record the operator could not already open.

## UI

`useDocumentPrint` (`apps/billing-web/src/components/document-print.tsx`) opens
the popup synchronously before fetching, waits a bounded 3s for images, prints,
then tears the window down. `DocumentPrintButton` adds the permission gate; it
returns `null` for a user without the scope, so the control is never mounted
rather than mounted-and-failing.

Each view supplies a module-level path builder so the callback identity is stable
across renders.

## Schema constraints

These are hard limits of the current schema, enforced by tests that read the
route source. Do not "fix" a query to use these columns — the route would 500.

- `po_items` has no `gst_rate`, so purchase orders cannot show a per-line GST.
- `pi_items` has no weight or purity columns.
- `return_items` stores no description, so sales returns join `invoice_items`
  for SKU and name.
- `purchase_returns` has only `grand_total`; no tax breakdown is shown.
- `PRINT_SETTING_KEYS` are read-only settings and are not permissions.

## Verification

Print geometry was checked in Chromium under print-media emulation for the five
documents that have persisted rows: `@page { size: A4; margin: 12mm }`,
`break-inside: avoid` on row and block boundaries, one `@media print` block, and
no clipped or overflowing text.

`purchase_returns` has no rows, so that renderer cannot be exercised against a
real record. It is instead covered two ways: by the unit tests, and by rendering
the real `renderPurchaseReturnDocument` output for a synthetic return in the same
browser pass. That synthetic pass confirmed a single `Grand Total` row with no
subtotal or tax breakdown, correct money grouping, a working logo, a clean
empty-items state, and the null-image fallback.

Note that the document logo is referenced as `/brand/WTG.webp`, which resolves
only because the print popup inherits the frontend origin. Serving the HTML from
any other origin (the API host, a bare static server) will show the
"Company logo unavailable" fallback.
