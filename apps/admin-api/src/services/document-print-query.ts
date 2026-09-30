// Shared SQL fragment for printable line items. Every print route selects its
// own columns but must resolve the thumbnail the same way, so the media
// fallback chain lives here instead of being copied into each query.
//
// Requires the item table to be aliased `it` and to expose `product_id`.
// The correlated subqueries are per-line but run inside one query, so a
// 50-line document still issues a single round trip; a per-line request would
// make printing N+1. Order matters: a synced thumbnail wins over a raw upload,
// which wins over the legacy product image.
export const printItemImageSelect = `coalesce(
  (select pm.thumb_url from product_media pm where pm.product_id = it.product_id and pm.thumb_url is not null order by pm.position limit 1),
  (select pm.src from product_media pm where pm.product_id = it.product_id order by pm.position limit 1),
  (select p.image_url from products p where p.id = it.product_id)
) as image_src`;
