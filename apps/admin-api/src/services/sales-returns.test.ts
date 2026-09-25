import test from "node:test";
import assert from "node:assert/strict";
import {
  round2,
  priceReturnLine,
  validateReturnAvailability,
  deriveReturnType,
  computeReturnTotals,
  processSalesReturn,
  type InvoiceItemRow,
  type InvoiceRow,
  type ProcessSalesReturnArgs,
  type ProcessSalesReturnResult,
} from "./sales-returns.js";

type ClientEntry = { text: string; values: unknown[] };

// Fake DB that routes responses by SQL prefix, recording every call.
// Prefix values may be a static row array or a function of the query values.
function fakeDb(overrides: Record<string, any[] | ((values: unknown[]) => any[])> = {}) {
  const calls: ClientEntry[] = [];
  const route = (text: string, values: unknown[]): any[] => {
    for (const prefix of Object.keys(overrides)) {
      if (text.startsWith(prefix)) {
        const value = overrides[prefix];
        return typeof value === "function" ? value(values) : (value ?? []);
      }
    }
    return [];
  };
  return {
    calls,
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values: values ?? [] });
      return { rows: route(text, values ?? []) };
    },
  };
}

function callFor(calls: ClientEntry[], fragment: string): ClientEntry | undefined {
  return calls.find((c) => c.text.includes(fragment));
}

function callsFor(calls: ClientEntry[], fragment: string): ClientEntry[] {
  return calls.filter((c) => c.text.includes(fragment));
}

function item(id: string, quantity: string, unitPrice: string, name = "Ring", gstRate = "3"): InvoiceItemRow {
  return { id, invoice_id: "inv1", product_id: "p1", sku: `SKU-${id}`, name, quantity, unit_price: unitPrice, gst_rate: gstRate };
}

function invoice(overrides: Partial<InvoiceRow> = {}): InvoiceRow {
  return {
    id: "inv1",
    invoice_number: "INV-2026-0001",
    customer_id: "c1",
    customer_name: "Acme Jewels",
    status: "Completed",
    payment_status: "Partially Paid",
    amount_paid: "3000",
    outstanding_balance: "7000",
    subtotal: "10000",
    discount: "0",
    gst_amount: "300",
    grand_total: "10300",
    payment_method: "Cash",
    ...overrides,
  };
}

// The DB echoes back the values the service actually inserted (returning *),
// so the fixture must derive from the query values, not a canned row.
function returnRowFromValues(values: unknown[]): Record<string, unknown> {
  return {
    id: "r1",
    return_number: "SR-2026-0001",
    invoice_id: values[0],
    return_type: values[1],
    refund_type: values[2],
    customer_id: values[3],
    customer_name: values[4],
    subtotal: values[5],
    gst_amount: values[6],
    grand_total: values[7],
    status: "Processed",
    idempotency_key: values[11],
  };
}

const defaultOverrides = {
  "select ri.invoice_item_id": [],
  "insert into sales_returns": (values: unknown[]) => [returnRowFromValues(values)],
  "select * from products": [{ id: "p1", stock_qty: 10 }],
  "update products": [{ stock_qty: 12 }],
};

// ---------- round2 ----------

test("round2 snaps floating point drift to the expected cent", () => {
  assert.equal(round2(0.1 + 0.2), 0.3);
  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(454.5454), 454.55);
  assert.equal(round2(7), 7);
});

// ---------- priceReturnLine ----------

test("priceReturnLine prices from the original invoice item, never the client", () => {
  const original = item("i1", "2", "4999.999");
  const line = priceReturnLine(original, 2);
  assert.equal(line.invoiceItemId, "i1");
  assert.equal(line.quantity, 2);
  assert.equal(line.unitPrice, 5000);
  assert.equal(line.lineTotal, 10000);
  assert.equal(line.gstRate, 3);
});

test("priceReturnLine keeps null product/sku as null", () => {
  const line = priceReturnLine({ id: "i1", invoice_id: "inv1", product_id: null, sku: null, name: "Manual", quantity: "1", unit_price: "100", gst_rate: "3" }, 1);
  assert.equal(line.productId, null);
  assert.equal(line.sku, null);
});

// ---------- validateReturnAvailability ----------

test("validateReturnAvailability rejects items outside the invoice", () => {
  assert.throws(
    () => validateReturnAvailability([item("i1", "1", "100")], [{ invoiceItemId: "nope", quantity: 1 }], new Map()),
    /is not part of the invoiced items/,
  );
});

test("validateReturnAvailability rejects quantity above the returnable amount", () => {
  assert.throws(
    () => validateReturnAvailability([item("i1", "2", "100")], [{ invoiceItemId: "i1", quantity: 3 }], new Map()),
    /exceeds the returnable quantity/,
  );
});

test("validateReturnAvailability accounts for previously-returned quantities", () => {
  const prior = new Map([["i1", 1]]);
  assert.throws(
    () => validateReturnAvailability([item("i1", "2", "100")], [{ invoiceItemId: "i1", quantity: 2 }], prior),
    /already returned 1, returnable 1/,
  );
  validateReturnAvailability([item("i1", "2", "100")], [{ invoiceItemId: "i1", quantity: 1 }], prior);
});

test("validateReturnAvailability accumulates duplicate request lines for the same item", () => {
  const invItems = [item("i1", "3", "100")];
  validateReturnAvailability(invItems, [{ invoiceItemId: "i1", quantity: 1 }, { invoiceItemId: "i1", quantity: 2 }], new Map());
  assert.throws(
    () => validateReturnAvailability(invItems, [{ invoiceItemId: "i1", quantity: 1 }, { invoiceItemId: "i1", quantity: 3 }], new Map()),
    /exceeds the returnable quantity/,
  );
});

// ---------- deriveReturnType ----------

test("deriveReturnType returns Full only when every line is returned in full", () => {
  const invItems = [item("i1", "2", "100"), item("i2", "3", "200")];
  assert.equal(deriveReturnType(invItems, [{ invoiceItemId: "i1", quantity: 2 }, { invoiceItemId: "i2", quantity: 3 }]), "Full");
  assert.equal(deriveReturnType(invItems, [{ invoiceItemId: "i1", quantity: 1 }, { invoiceItemId: "i2", quantity: 3 }]), "Partial");
  assert.equal(deriveReturnType(invItems, [{ invoiceItemId: "i1", quantity: 2 }]), "Partial");
  assert.equal(deriveReturnType(invItems, []), "Partial");
});

// ---------- computeReturnTotals ----------

test("computeReturnTotals reproduces the invoice totals on a full return (proportional discount)", () => {
  const lines = [
    priceReturnLine(item("i1", "1", "5000", "Bangle A"), 1),
    priceReturnLine(item("i2", "1", "6000", "Bangle B"), 1),
  ];
  const totals = computeReturnTotals(lines, { subtotal: "10000", discount: "1000" });
  assert.deepEqual(totals, { subtotal: 10000, discount: 1000, gstAmount: 300, roundOff: 0, grandTotal: 10300 });
});

test("computeReturnTotals on a partial return allocates the discount proportionally", () => {
  const line = priceReturnLine(item("i1", "1", "5000", "Bangle A"), 1);
  const totals = computeReturnTotals([line], { subtotal: "10000", discount: "1000" });
  assert.deepEqual(totals, { subtotal: 4545.45, discount: 454.55, gstAmount: 136.36, roundOff: 0.19, grandTotal: 4682 });
});

test("computeReturnTotals with no discount applies GST at the line rate", () => {
  const line = priceReturnLine(item("i1", "1", "5150", "Chain"), 1);
  const totals = computeReturnTotals([line], { subtotal: "5150", discount: "0" });
  assert.deepEqual(totals, { subtotal: 5150, discount: 0, gstAmount: 154.5, roundOff: 0.5, grandTotal: 5305 });
});

// ---------- processSalesReturn ----------

function args(overrides: Partial<ProcessSalesReturnArgs> = {}): ProcessSalesReturnArgs {
  return {
    invoice: invoice(),
    invItems: [item("i-a", "2", "5000", "Bangle")],
    requestItems: [{ invoiceItemId: "i-a", quantity: 2 }],
    refundType: "Refund",
    customerId: "c1",
    customerName: "Acme Jewels",
    reason: "Damaged",
    idempotencyKey: "key-1",
    userId: "u1",
    ...overrides,
  };
}

async function run(overrides: Partial<ProcessSalesReturnArgs> = {}, dbOverrides: Record<string, any[] | ((values: unknown[]) => any[])> = defaultOverrides) {
  const client = fakeDb(dbOverrides);
  const result = await processSalesReturn(client, args(overrides));
  return { client, result };
}

test("processSalesReturn restocks inventory and records a Sales Return movement", async () => {
  const { client } = await run();
  const stock = callFor(client.calls, "insert into stock_movements");
  assert.ok(stock, "expected a stock movement");
  assert.match(stock.text, /'Sales Return'/);
  assert.equal(stock.values[1], 2, "quantity_change is the returned quantity");
  const restock = callFor(client.calls, "update products");
  assert.ok(restock);
  assert.equal(restock.values[0], 2, "stock_qty is increased by the returned quantity");
  assert.equal(restock.values[1], "p1");
  assert.ok(callFor(client.calls, "insert into return_items"), "return items are persisted");
});

test("processSalesReturn reduces the receivable and refunds the excess", async () => {
  const { client, result } = await run();
  assert.equal(result.returnType, "Full");
  assert.equal(result.priorOutstanding, 7000);
  assert.equal(result.newOutstanding, 0);
  assert.equal(result.refundAmount, 3300);

  const invoiceUpdate = callFor(client.calls, "update invoices");
  assert.ok(invoiceUpdate);
  assert.match(invoiceUpdate.text, /status = 'Returned', payment_status = 'Returned', outstanding_balance = 0/);

  const customerUpdate = callFor(client.calls, "update customers");
  assert.ok(customerUpdate);
  assert.equal(customerUpdate.values[0], 10300, "total_purchases is reduced by the return amount");
  assert.equal(customerUpdate.values[1], 7000, "outstanding_balance is reduced by owedReduction");
  assert.equal(customerUpdate.values[2], "c1");

  const payment = callFor(client.calls, "insert into payments");
  assert.ok(payment, "a refund payment is recorded when refundAmount > 0");
  assert.match(payment.text, /'Outgoing', 'Refund'/);
  assert.match(payment.text, /'Completed'/);
  assert.equal(payment.values[3], 3300);
  assert.equal(payment.values[4], "Cash");

  const ledger = callFor(client.calls, "insert into ledger_entries");
  assert.ok(ledger, "a ledger entry is recorded for the refund");
  assert.match(ledger.text, /'Sales Return Refund'/);
  assert.equal(ledger.values[1], 3300);
});

test("processSalesReturn refunds the full amount when the invoice was already paid", async () => {
  const { result } = await run({
    invoice: invoice({ amount_paid: "10300", outstanding_balance: "0", payment_status: "Paid" }),
  });
  assert.equal(result.priorOutstanding, 0);
  assert.equal(result.newOutstanding, 0);
  assert.equal(result.refundAmount, 10300);
});

test("processSalesReturn does not create payments or ledger entries for Credit Note / Exchange", async () => {
  const { result, client } = await run({
    invoice: invoice({ amount_paid: "10300", outstanding_balance: "0", payment_status: "Paid" }),
    refundType: "Credit Note",
  });
  assert.equal(result.refundAmount, 10300);
  assert.equal(callsFor(client.calls, "insert into payments").length, 0, "no cash refund for a credit note");
  assert.equal(callsFor(client.calls, "insert into ledger_entries").length, 0, "no ledger entry for a credit note");
  assert.equal(callsFor(client.calls, "insert into activity_logs").length, 1, "every return is audited");
});

test("processSalesReturn on a partial return recomputes outstanding and payment status", async () => {
  const invItems = [item("i-a", "2", "5000", "Bangle"), item("i-b", "1", "6000", "Earring")];
  const paidInv = invoice({ subtotal: "16000", gst_amount: "480", grand_total: "16480", payment_status: "Unpaid", amount_paid: "0", outstanding_balance: "16480" });
  const { client, result } = await run({
    invoice: paidInv,
    invItems,
    requestItems: [{ invoiceItemId: "i-a", quantity: 1 }],
  });
  assert.equal(result.returnType, "Partial");
  assert.equal(result.priorOutstanding, 16480);
  assert.equal(result.newOutstanding, 11330);
  assert.equal(result.refundAmount, 0, "no cash refund when the return is fully absorbed by the receivable");

  const invoiceUpdate = callFor(client.calls, "update invoices");
  assert.ok(invoiceUpdate);
  assert.match(invoiceUpdate.text, /set outstanding_balance = \$2, payment_status = \$3/);
  assert.equal(invoiceUpdate.values[1], 11330);
  assert.equal(invoiceUpdate.values[2], "Unpaid");
  assert.equal(callsFor(client.calls, "insert into payments").length, 0);
});

test("processSalesReturn refunds the excess even on a partial return", async () => {
  const invItems = [item("i-a", "2", "5000", "Bangle"), item("i-b", "1", "6000", "Earring")];
  const paidInv = invoice({ subtotal: "16000", gst_amount: "480", grand_total: "16480", payment_status: "Partially Paid", amount_paid: "16000", outstanding_balance: "480" });
  const { client, result } = await run({
    invoice: paidInv,
    invItems,
    requestItems: [{ invoiceItemId: "i-a", quantity: 1 }],
  });
  assert.equal(result.newOutstanding, 0);
  assert.equal(result.refundAmount, 4670);

  const invoiceUpdate = callFor(client.calls, "update invoices");
  assert.ok(invoiceUpdate);
  assert.equal(invoiceUpdate.values[1], 0);
  assert.equal(invoiceUpdate.values[2], "Paid");
  const payment = callFor(client.calls, "insert into payments");
  assert.ok(payment);
  assert.equal(payment.values[3], 4670);
});

test("processSalesReturn rejects returns on Cancelled, Returned and Draft invoices", async () => {
  for (const status of ["Cancelled", "Returned", "Draft"]) {
    const client = fakeDb(defaultOverrides);
    await assert.rejects(
      processSalesReturn(client, args({ invoice: invoice({ status }) })),
      (err: unknown) => err instanceof Error && /Returns cannot be processed on .* invoices/.test(err.message),
      `expected rejection for status ${status}`,
    );
  }
});

test("processSalesReturn rejects quantities already returned on a previous return", async () => {
  const client = fakeDb({
    ...defaultOverrides,
    "select ri.invoice_item_id": [{ invoice_item_id: "i-a", returned_qty: "2" }],
  });
  await assert.rejects(
    processSalesReturn(client, args({ requestItems: [{ invoiceItemId: "i-a", quantity: 1 }] })),
    (err: unknown) => err instanceof Error && /exceeds the returnable quantity/.test(err.message),
  );
});

test("processSalesReturn persists the idempotency key on the return", async () => {
  const { client } = await run();
  const insert = callFor(client.calls, "insert into sales_returns");
  assert.ok(insert);
  assert.match(insert.text, /idempotency_key/);
  assert.equal(insert.values[11], "key-1");
  assert.equal(insert.values[2], "Refund");
});

test("processSalesReturn returns the full result shape with server-derived pricing", async () => {
  const { result } = await run();
  assert.equal(result.salesReturn.return_number, "SR-2026-0001");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0]?.unitPrice, 5000);
  assert.equal(result.totals.grandTotal, 10300);
  const expected: ProcessSalesReturnResult = result;
  assert.ok(expected.salesReturn.id);
});