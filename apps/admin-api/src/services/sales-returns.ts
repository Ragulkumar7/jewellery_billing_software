// Sales Return processing — the single authoritative implementation of the
// Sales Return financial flow. Prices and totals are always derived from the
// original invoice items (never from the client), quantities are constrained
// to the still-returnable amount, and the invoice/customer financial effects,
// stock restock, refund payment and ledger entry all happen in one transaction.

import { badRequest, conflict } from "../middleware/http-error.js";
import { computeReturnTotals, round2 } from "./finance.js";

export { computeReturnTotals, round2 };

export type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: any[] }>;
};

export type ReturnRequestItem = {
  invoiceItemId: string;
  quantity: number;
};

export type ReturnRefundType = "Refund" | "Exchange" | "Credit Note";

export type InvoiceItemRow = {
  id: string;
  invoice_id: string;
  product_id: string | null;
  sku: string | null;
  name: string;
  quantity: string | number;
  unit_price: string | number;
  gst_rate: string | number;
};

export type InvoiceRow = {
  id: string;
  invoice_number: string;
  customer_id: string | null;
  customer_name: string;
  status: string;
  payment_status: string;
  amount_paid: string | number;
  outstanding_balance: string | number;
  subtotal: string | number;
  discount: string | number;
  gst_amount: string | number;
  grand_total: string | number;
  payment_method: string | null;
};

export type PricedReturnLine = {
  invoiceItemId: string;
  productId: string | null;
  sku: string | null;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  gstRate: number;
};

export type ReturnTotals = {
  subtotal: number;
  discount: number;
  gstAmount: number;
  roundOff: number;
  grandTotal: number;
};

export type SalesReturnRow = {
  id: string;
  return_number: string;
  invoice_id: string;
  return_type: "Full" | "Partial";
  refund_type: ReturnRefundType;
  customer_id: string | null;
  customer_name: string;
  subtotal: string | number;
  gst_amount: string | number;
  grand_total: string | number;
  status: string;
  idempotency_key: string | null;
};

// Price a returned line from the original invoice item. Client-supplied unit
// prices and line totals are never trusted — a return always reverses the
// exact values the customer was invoiced.
export function priceReturnLine(original: InvoiceItemRow, quantity: number): PricedReturnLine {
  const unitPrice = round2(Number(original.unit_price));
  return {
    invoiceItemId: original.id,
    productId: original.product_id ?? null,
    sku: original.sku ?? null,
    name: original.name,
    quantity,
    unitPrice,
    lineTotal: round2(unitPrice * quantity),
    gstRate: Number(original.gst_rate),
  };
}

// Validate that the requested quantities do not exceed what may still be
// returned (invoiced minus previously-returned). Throws on the first
// violation; the caller's transaction is rolled back by the route.
export function validateReturnAvailability(
  invItems: InvoiceItemRow[],
  requestItems: ReturnRequestItem[],
  alreadyReturned: Map<string, number>,
): void {
  const invoiced = new Map(invItems.map((r) => [r.id, r]));
  const requested = new Map<string, number>();
  for (const item of requestItems) {
    const original = invoiced.get(item.invoiceItemId);
    if (!original) throw badRequest(`Return item ${item.invoiceItemId} is not part of the invoiced items`);
    const prior = alreadyReturned.get(item.invoiceItemId) ?? 0;
    const current = requested.get(item.invoiceItemId) ?? 0;
    const available = Math.max(0, Number(original.quantity) - prior - current);
    if (item.quantity > available) {
      throw badRequest(
        `Return quantity ${item.quantity} for ${original.name} exceeds the returnable quantity ` +
        `(invoiced ${Number(original.quantity)}, already returned ${prior}, returnable ${available})`,
      );
    }
    requested.set(item.invoiceItemId, current + item.quantity);
  }
}

// The return type is derived from the actual quantities, never from the
// client: Full only when every invoiced line is returned in full.
export function deriveReturnType(invItems: InvoiceItemRow[], requestItems: ReturnRequestItem[]): "Full" | "Partial" {
  const requested = new Map<string, number>();
  for (const item of requestItems) requested.set(item.invoiceItemId, (requested.get(item.invoiceItemId) ?? 0) + item.quantity);
  for (const original of invItems) {
    if ((requested.get(original.id) ?? 0) < Number(original.quantity)) return "Partial";
  }
  return invItems.length > 0 ? "Full" : "Partial";
}

export type ProcessSalesReturnArgs = {
  invoice: InvoiceRow;
  invItems: InvoiceItemRow[];
  requestItems: ReturnRequestItem[];
  refundType: ReturnRefundType;
  customerId: string | null;
  customerName: string | null;
  reason: string | null;
  idempotencyKey: string | null;
  userId: string | null;
};

export type ProcessSalesReturnResult = {
  salesReturn: SalesReturnRow;
  items: PricedReturnLine[];
  totals: ReturnTotals;
  returnType: "Full" | "Partial";
  priorOutstanding: number;
  newOutstanding: number;
  refundAmount: number;
};

// Runs inside the route's transaction. The invoice row must already be locked
// by the caller (select ... for update) so concurrent returns on the same
// invoice serialize and the already-returned accumulation is race-free.
export async function processSalesReturn(client: Queryable, args: ProcessSalesReturnArgs): Promise<ProcessSalesReturnResult> {
  const { invoice, invItems, requestItems, refundType, customerId, customerName, reason, idempotencyKey, userId } = args;
  if (["Cancelled", "Returned", "Draft"].includes(invoice.status)) {
    throw conflict(`Returns cannot be processed on ${invoice.status} invoices`);
  }

  const priorReturns = await alreadyReturnedByItem(client, invoice.id);
  validateReturnAvailability(invItems, requestItems, priorReturns);

  const invoiced = new Map(invItems.map((r) => [r.id, r]));
  const lines: PricedReturnLine[] = [];
  for (const item of requestItems) {
    const original = invoiced.get(item.invoiceItemId);
    if (!original) throw badRequest(`Return item ${item.invoiceItemId} is not part of the invoiced items`);
    lines.push(priceReturnLine(original, item.quantity));
  }

  const totals = computeReturnTotals(lines, invoice);
  const returnType = deriveReturnType(invItems, requestItems);
  const processedBy = userId ? String(userId) : null;

  const returnResult = await client.query(
    `insert into sales_returns (invoice_id, return_type, refund_type, return_date, customer_id, customer_name, subtotal, gst_amount, grand_total, reason, status, processed_by, created_by, processed_at, idempotency_key)
     values ($1,$2,$3,current_date,$4,$5,$6,$7,$8,$9,'Processed',$10,$11,now(),$12) returning *`,
    [invoice.id, returnType, refundType, customerId ?? null, customerName ?? invoice.customer_name,
     round2(totals.subtotal), round2(totals.gstAmount), round2(totals.grandTotal), reason ?? null,
     processedBy, userId ?? null, idempotencyKey],
  );
  const ret = returnResult.rows[0] as SalesReturnRow | undefined;
  if (!ret) throw new Error("Failed to create the sales return");

  for (const line of lines) {
    await client.query(
      `insert into return_items (return_id, invoice_item_id, product_id, sku, name, quantity, unit_price, line_total)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ret.id, line.invoiceItemId, line.productId ?? null, line.sku ?? null, line.name, line.quantity, line.unitPrice, line.lineTotal],
    );
    if (!line.productId) continue;
    const productResult = await client.query("select * from products where id = $1 for update", [line.productId]);
    if (!productResult.rows[0]) continue;
    const qty = Math.round(line.quantity);
    const updated = await client.query(
      "update products set stock_qty = stock_qty + $1, sold_qty = greatest(0, sold_qty - $1), stock_updated_at = now() where id = $2 returning stock_qty",
      [qty, line.productId],
    );
    await client.query(
      `insert into stock_movements (product_id, movement_type, quantity_change, resulting_qty, reference, reference_type, notes, created_by)
       values ($1, 'Sales Return', $2, $3, $4, 'Return', $5, $6)`,
      [line.productId, qty, updated.rows[0]?.stock_qty ?? 0, ret.return_number, `Returned ${qty} of ${line.name}`, userId ?? null],
    );
  }

  // Financial reversal: reduce the invoice's receivable by the returned value,
  // but only up to what the customer still owed. Anything beyond the owed
  // amount is cash the customer is owed back (refund).
  const returnAmount = round2(Number(ret.grand_total));
  const priorOutstanding = round2(Number(invoice.outstanding_balance));
  const owedReduction = round2(Math.min(priorOutstanding, returnAmount));
  const newOutstanding = round2(priorOutstanding - owedReduction);
  const refundAmount = round2(returnAmount - owedReduction);

  if (returnType === "Full") {
    await client.query(
      "update invoices set status = 'Returned', payment_status = 'Returned', outstanding_balance = 0, returned_at = now(), returned_by = $2, updated_at = now() where id = $1",
      [invoice.id, userId ?? null],
    );
  } else {
    const newPaymentStatus = newOutstanding <= 0 ? "Paid" : Number(invoice.amount_paid) > 0 ? "Partially Paid" : "Unpaid";
    await client.query(
      "update invoices set outstanding_balance = $2, payment_status = $3, updated_at = now() where id = $1",
      [invoice.id, newOutstanding, newPaymentStatus],
    );
  }

  if (invoice.customer_id) {
    await client.query(
      "update customers set total_purchases = greatest(0, total_purchases - $1), outstanding_balance = greatest(0, outstanding_balance - $2) where id = $3",
      [returnAmount, owedReduction, invoice.customer_id],
    );
  }

  if (refundType === "Refund" && refundAmount > 0.005) {
    await client.query(
      `insert into payments (payment_number, direction, payment_type, party_name, party_id, reference, amount, payment_method, status, notes, payment_date, created_by)
       values ('PAY-' || to_char(current_date, 'YYYY') || '-' || nextval('payment_number_seq'), 'Outgoing', 'Refund', $1, $2, $3, $4, $5, 'Completed', $6, current_date, $7)`,
      [invoice.customer_name, invoice.customer_id ?? null, ret.return_number, refundAmount, invoice.payment_method ?? "Cash",
       `Refund on sales return ${ret.return_number} for invoice ${invoice.invoice_number}`, userId ?? null],
    );
    await client.query(
      "insert into ledger_entries (transaction_type, reference, debit, credit, description, created_by) values ('Sales Return Refund', $1, $2, 0, $3, $4)",
      [ret.return_number, refundAmount, `Refund ₹${refundAmount} on sales return ${ret.return_number} for invoice ${invoice.invoice_number}`, userId ?? null],
    );
  }

  await client.query(
    `insert into activity_logs (user_id, module, action, record_id, record_type, new_value, remarks) values ($1, 'Sales', 'Processed Sales Return', $2, 'Sales Return', $3, $4)`,
    [userId ?? null, ret.id,
     JSON.stringify({ returnNumber: ret.return_number, invoiceNumber: invoice.invoice_number, total: returnAmount, returnType, refundType, refundAmount }),
     `Sales return ${ret.return_number} processed for invoice ${invoice.invoice_number} — ₹${returnAmount}`],
  );

  return { salesReturn: ret, items: lines, totals, returnType, priorOutstanding, newOutstanding, refundAmount };
}

async function alreadyReturnedByItem(client: Queryable, invoiceId: string): Promise<Map<string, number>> {
  const { rows } = await client.query(
    `select ri.invoice_item_id as invoice_item_id, coalesce(sum(ri.quantity), 0)::float8 as returned_qty
     from return_items ri join sales_returns sr on sr.id = ri.return_id
     where sr.invoice_id = $1 and sr.status = 'Processed'
     group by ri.invoice_item_id`,
    [invoiceId],
  );
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.invoice_item_id as string, Number(r.returned_qty));
  return map;
}