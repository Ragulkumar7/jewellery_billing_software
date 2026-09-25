import test from "node:test";
import assert from "node:assert/strict";
import { restockCancellation } from "./sales-cancellation.js";

type ClientEntry = { text: string; values: unknown[] };

function fakeDb(rowsByPrefix: Record<string, any[] | ((values: unknown[]) => any[])>) {
  const calls: ClientEntry[] = [];
  const route = (text: string, values: unknown[]): any[] => {
    for (const prefix of Object.keys(rowsByPrefix)) {
      if (text.startsWith(prefix)) {
        const value = rowsByPrefix[prefix];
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

const invoice = {
  id: "inv1",
  invoice_number: "INV-1",
  customer_id: "c1",
  grand_total: "1000",
  outstanding_balance: "1000",
};

const items = [
  { id: "i1", product_id: "p1", quantity: "3" },
  { id: "i2", product_id: "p2", quantity: "2" },
];

function restocks(calls: ClientEntry[]) {
  return calls.filter((c) => c.text.includes("update products"));
}

const baseDb = {
  "select id from products": [{ id: "p1" }],
  "update products": [{ stock_qty: 12 }],
};

function returnedDb(returnedByItem: Array<Record<string, unknown>>, returnedAmount: string) {
  return {
    ...baseDb,
    "select ri.invoice_item_id": returnedByItem,
    "select coalesce(sum(grand_total)": [{ amount: returnedAmount }],
  };
}

test("restockCancellation restocks the full quantity when nothing was returned", async () => {
  const client = fakeDb(returnedDb([], "0"));
  await restockCancellation(client, invoice, items, "u1");
  const rs = restocks(client.calls);
  assert.equal(rs.length, 2);
  const line1 = rs[0];
  const line2 = rs[1];
  assert.ok(line1, "first line is restocked");
  assert.ok(line2, "second line is restocked");
  assert.equal(line1.values[0], 3, "line 1 restocks its full quantity");
  assert.equal(line1.values[1], "p1");
  assert.equal(line2.values[0], 2, "line 2 restocks its full quantity");
  assert.equal(line2.values[1], "p2");
});

test("restockCancellation restocks only the net quantity after a partial return", async () => {
  const client = fakeDb(returnedDb([{ invoice_item_id: "i1", returned_qty: "1" }], "400"));
  await restockCancellation(client, invoice, items, "u1");
  const rs = restocks(client.calls);
  assert.equal(rs.length, 2);
  const line1 = rs[0];
  const line2 = rs[1];
  assert.ok(line1, "first line is restocked");
  assert.ok(line2, "second line is restocked");
  assert.equal(line1.values[0], 2, "line 1 net = 3 − 1 already returned");
  assert.equal(line1.values[1], "p1");
  assert.equal(line2.values[0], 2, "line 2 untouched by the return");
});

test("restockCancellation skips a line fully returned and passes through the rest", async () => {
  const client = fakeDb(returnedDb([{ invoice_item_id: "i1", returned_qty: "3" }], "600"));
  await restockCancellation(client, invoice, items, "u1");
  const rs = restocks(client.calls);
  assert.equal(rs.length, 1, "fully-returned line 1 is skipped");
  const remainder = rs[0];
  assert.ok(remainder, "a line remains to be restocked");
  assert.equal(remainder.values[0], 2, "line 2 restocks its full quantity");
  assert.equal(remainder.values[1], "p2");
});

test("restockCancellation writes a Cancellation movement per restocked line with invoice reference", async () => {
  const client = fakeDb(returnedDb([], "0"));
  await restockCancellation(client, invoice, items, "u1");
  const movements = client.calls.filter((c) => c.text.includes("insert into stock_movements"));
  assert.equal(movements.length, 2);
  const first = movements[0];
  assert.ok(first, "a movement is written");
  assert.match(first.text, /'Cancellation'/);
  assert.match(first.text, /'Invoice'/);
  assert.equal(first.values[1], 3, "line 1 movement quantity_change = restocked qty");
  assert.equal(first.values[2], 12, "movement carries resulting stock");
  assert.equal(first.values[3], "INV-1", "movement references the invoice number");
  assert.equal(first.values[4], "u1", "movement records the cancelling user");
});

test("restockCancellation reverses the customer by the non-returned value only", async () => {
  const client = fakeDb(returnedDb([{ invoice_item_id: "i1", returned_qty: "1" }], "400"));
  await restockCancellation(client, invoice, items, "u1");
  const update = callFor(client.calls, "update customers");
  assert.ok(update, "customer is updated");
  assert.equal(update.values[0], 600, "total_purchases reversal = 1000 − 400 already returned");
  assert.equal(update.values[1], 1000, "outstanding reversal is the still-owed value");
  assert.equal(update.values[2], "c1");
});

test("restockCancellation skips the customer reversal for walk-in invoices", async () => {
  const client = fakeDb(returnedDb([], "0"));
  await restockCancellation(client, { ...invoice, customer_id: null }, items, "u1");
  assert.ok(!callFor(client.calls, "update customers"), "no customer update for walk-in");
});