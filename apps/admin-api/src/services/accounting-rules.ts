// Shared accounting rules for the derived ledger and the returns summaries.
// The ERP runs a simplified single-sided ledger; these helpers encode the sign
// conventions and report bases so the routes and the tests agree on semantics.

export type PaymentDirection = "Incoming" | "Outgoing";

// Debit/credit split for a payment row.
//
// Sales invoices and purchase invoices are both posted as debits. Settling
// them must therefore reduce the running deficit, so a payment is a credit
// when money moves toward the business (Incoming) or when an Outgoing payment
// settles a supplier payable. Refunds and other outgoings stay debits because
// they reduce the balance the same way an expense does.
export function ledgerSign(direction: PaymentDirection, paymentType: string, amount: number): { debit: number; credit: number } {
  if (direction === "Incoming" || paymentType === "Supplier Payment") {
    return { debit: 0, credit: amount };
  }
  return { debit: amount, credit: 0 };
}

// SQL expressions for the payments branch of the derived ledger CTE. These must
// stay in lockstep with ledgerSign(); the ledger endpoint derives its entries
// from the source tables and never reads ledger_entries.
export function paymentLedgerCaseSql(): { debitCase: string; creditCase: string } {
  return {
    debitCase: "case when p.direction = 'Outgoing' and p.payment_type <> 'Supplier Payment' then p.amount::float8 else 0 end",
    creditCase: "case when p.direction = 'Incoming' or p.payment_type = 'Supplier Payment' then p.amount::float8 else 0 end",
  };
}

export type ReturnsSummaryArgs = { from?: string; to?: string };

// Summary of processed sales returns for the sales and GST reports. Only a full
// return flips the invoice to 'Returned' and such invoices are excluded from
// the sales base, so their returns are excluded here too, otherwise the
// reversal would be subtracted a second time. The value uses the ex-GST
// subtotal to match the net-sales / taxable-value bases of both reports.
export function buildSalesReturnsSummary(args: ReturnsSummaryArgs): { sql: string; params: string[] } {
  const conds: string[] = ["r.status = 'Processed'", "coalesce(ret_inv.status, '') <> 'Returned'"];
  const params: string[] = [];
  if (args.from) { params.push(args.from); conds.push(`r.return_date >= $${params.length}`); }
  if (args.to) { params.push(args.to); conds.push(`r.return_date <= $${params.length}`); }
  return {
    sql: `select coalesce(sum(r.subtotal),0)::float8 as returns_value, coalesce(sum(r.gst_amount),0)::float8 as returns_gst, count(*)::int as returns_count from sales_returns r left join invoices ret_inv on ret_inv.id = r.invoice_id where ${conds.join(" and ")}`,
    params,
  };
}