# Product Barcodes

Every `products` row is one sellable SKU, so the barcode lives on `products`.
The ERP is the only system that allocates barcodes. Shopify receives them
outbound, but a Shopify write never changes `products.barcode`.

## Two kinds of barcode

| Kind | Shape | Who assigns it |
| --- | --- | --- |
| System-issued | `OPL` + 9 digits, e.g. `OPL000000001` | The API, from the `product_barcode_seq` sequence |
| Manual | 1–32 characters, `A–Z0–9` only, e.g. `ABC123` | You, on a product that already exists |

Manual values are trimmed and uppercased before they are stored, so
` opl000000042 ` and `OPL000000042` can never become two different barcodes that
a case-sensitive unique index would treat as distinct. Nothing else is
coerced: a hyphen is *not* stripped, so `ABC-123` is rejected with a 400 rather
than silently rewritten to something the printed label would not match.

### The `OPL` namespace is reserved

A manual barcode may **never** start with `OPL`. That prefix belongs to the
sequence allocator, so letting a person hand-write a value in it would make a
later allocation collide with a barcode that is already printed on a label. The
API and the database CHECK both reject it.

### Numbers are never reused

Allocation uses `nextval`, which is consumed even when the surrounding
transaction rolls back. Gaps in the sequence are therefore expected and normal —
they are the cost of guaranteeing that a number already printed on a label can
never be handed to a different product. Do not "clean up" a gap by renumbering.

## How a barcode gets assigned

- **Creating a product** — leave the barcode blank and the API allocates one
  inside the same transaction as the insert, so a product never exists without a
  barcode.
- **Editing a product** — the generic `PUT /api/products/:id` **rejects** a
  `barcode` field. A barcode change must go through the dedicated endpoint so
  that every swap is attributable to a user in the audit log.
- **Bulk backfill** — see below.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/products/barcode/:barcode` | Exact lookup, used by scanners. Exact match only |
| `PUT /api/products/:id/barcode` | Replace a barcode; row-locked and audited |
| `GET /api/products/export` | CSV export including a `Barcode` column |

The lookup route is registered ahead of the uuid-parameterised product routes so
the literal `barcode` path segment cannot be swallowed by them. A scan is
normalized (trimmed, uppercased) before it is validated, so a lowercase or
whitespace-padded scan still resolves the right product. Matching is an index
seek on the unique `products_barcode_key` index — a partial or case-insensitive
match is never attempted, because two different barcodes must never resolve to
one product.

## Scanning in the billing UI

The scanner is on the product picker of **Create New Invoice** and **Create New
Sales Order**. Typing or scanning a code and pressing Enter adds the product to
the cart; scanning the same code again increments the existing line rather than
adding a duplicate. The existing free-text product search by name, SKU and
category is unchanged — scanning is an exact lookup, not a filter.

## Labels

The product form shows a live Code 128 label preview, so the printed code can be
checked before a label run. Code 128 is used because it encodes the full
alphanumeric range that both the system-issued and manual formats need.

## Backfilling existing products

```bash
pnpm --filter admin-api generate-barcodes -- --dry-run
pnpm --filter admin-api generate-barcodes
pnpm --filter admin-api generate-barcodes -- --batch-size 500 --limit 100
```

`--dry-run` reports how many products still need a barcode and allocates
nothing, so it is safe on production as a read-only check.

The command only ever touches rows where `barcode is null` and commits per row,
so it is **idempotent and resumable**: re-running it assigns nothing, and an
interrupted run can simply be run again. Concurrent runs are safe — rows are
claimed with `FOR UPDATE SKIP LOCKED` and the update is guarded by
`barcode is null`, so a number is issued exactly once even if two runs overlap.

## Audit checks

`pnpm --filter admin-api audit-db` includes four barcode invariants:

| Check | Catches |
| --- | --- |
| `barcode-uniqueness` | Two products sharing a code |
| `barcode-format` | A value that fails the storage invariant |
| `barcode-no-empty-string` | `''`, which is neither scannable nor a real "not allocated yet" |
| `barcode-generated-namespace` | A malformed `OPL` value, or the sequence sitting *behind* a value already in use |

That last one is the important one: if a sequence is ever behind the highest
allocated code, the next allocation could reissue a barcode that is already on a
printed label. The check fails loudly rather than letting that happen silently.

See `docs/operations-runbook.md` for the wider database audit procedure.
