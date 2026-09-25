// Invoice cancellation restock — restocks the *net* still-saleable quantity.
// A prior partial Sales Return already returned some units (restocked +X) and
// reduced the customer's total_purchases by that amount; cancelling the invoice
// must not restock or reverse those units a second time (BATCH-10C-S14).

export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
};

export type CancellationInvoice = {
  id: string;
  invoice_number: string;
  customer_id: string | null;
  grand_total: string | number;
  outstanding_balance: string | number;
};

export type CancellationItem = {
  id: string;
  product_id: string | null;
  quantity: string | number;
};

// Quantity already returned on a prior, processed Sales Return, per invoice item.
async function returnedQuantities(client: Queryable, invoiceId: string): Promise<Map<string, number>> {
  const result = await client.query(
    `select ri.invoice_item_id,
            coalesce(sum(ri.quantity), 0)::float8 as returned_qty
     from return_items ri
     join sales_returns sr on sr.id = ri.return_id
     where sr.invoice_id = $1 and sr.status = 'Processed'
     group by ri.invoice_item_id`,
    [invoiceId],
  );
  return new Map(result.rows.map((r) => [r.invoice_item_id, Number(r.returned_qty)]));
}

// Total value already returned on prior processed Sales Returns for the invoice.
async function returnedAmount(client: Queryable, invoiceId: string): Promise<number> {
  const result = await client.query(
    `select coalesce(sum(grand_total), 0)::float8 as amount
     from sales_returns where invoice_id = $1 and status = 'Processed'`,
    [invoiceId],
  );
  return Number(result.rows[0]?.amount ?? 0);
}

// Restock each item by the quantity not yet returned, record a Cancellation
// movement per restocked item, and reverse the customer's totals by the
// still-saleable (non-returned) value only. Caller owns the transaction.
export async function restockCancellation(
  client: Queryable,
  invoice: CancellationInvoice,
  items: CancellationItem[],
  userId: string | null,
): Promise<void> {
  const returned = await returnedQuantities(client, invoice.id);
  for (const item of items) {
    if (!item.product_id) continue;
    const alreadyReturned = returned.get(item.id) ?? 0;
    const netQty = Math.round(Number(item.quantity)) - alreadyReturned;
    if (netQty <= 0) continue;
    const productResult = await client.query("select id from products where id = $1", [item.product_id]);
    if (!productResult.rows[0]) continue;
    const updated = await client.query(
      "update products set stock_qty = stock_qty + $1, sold_qty = greatest(0, sold_qty - $1), stock_updated_at = now() where id = $2 returning stock_qty",
      [netQty, item.product_id],
    );
    await client.query(
      "insert into stock_movements (product_id, movement_type, quantity_change, resulting_qty, reference, reference_type, created_by) values ($1, 'Cancellation', $2, $3, $4, 'Invoice', $5)",
      [item.product_id, netQty, updated.rows[0]?.stock_qty ?? 0, invoice.invoice_number, userId ?? null],
    );
  }

  if (invoice.customer_id) {
    // The already-returned value was already reversed on the customer at return
    // time; reverse only the remaining saleable value so no double-counting.
    const netValue = Math.max(0, Number(invoice.grand_total) - (await returnedAmount(client, invoice.id)));
    const netOutstanding = Math.max(0, Number(invoice.outstanding_balance));
    await client.query(
      "update customers set total_purchases = greatest(0, total_purchases - $1), outstanding_balance = greatest(0, outstanding_balance - $2) where id = $3",
      [netValue, netOutstanding, invoice.customer_id],
    );
  }
}