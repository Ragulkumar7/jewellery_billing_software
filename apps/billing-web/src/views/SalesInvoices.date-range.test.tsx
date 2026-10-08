import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import SalesInvoices, { type SalesInvoice } from './SalesInvoices';
import { api } from '@/lib/api';

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: vi.fn(),
}));

const mockedApi = vi.mocked(api);

function resolveWith(data: unknown) {
  mockedApi.mockImplementation((async () => data) as unknown as typeof api);
}

function invoiceRow(over: Partial<SalesInvoice>): SalesInvoice {
  return {
    id: 'inv-1',
    invoice_number: 'SI-2026-001',
    customer_id: null,
    customer_name: 'Walk-in Customer',
    customer_mobile: null,
    invoice_type: 'Retail',
    invoice_date: '2026-10-06',
    status: 'Paid',
    payment_status: 'Paid',
    payment_method: 'Cash',
    subtotal: 1000,
    discount: 0,
    gst_amount: 30,
    round_off: 0,
    grand_total: 1030,
    amount_paid: 1030,
    outstanding_balance: 0,
    silver_rate: 90,
    ...over,
  };
}

beforeEach(() => {
  mockedApi.mockReset();
  resolveWith([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Sales Invoices date range filter', () => {
  it('requests the invoice list with the header date range', async () => {
    render(<SalesInvoices permissions={['*']} onNavigate={() => {}} from="2026-10-05" to="2026-10-08" />);

    await waitFor(() => expect(mockedApi).toHaveBeenCalledTimes(1));
    const url = String(mockedApi.mock.calls[0][0]);
    expect(url).toContain('/api/invoices?');
    expect(url).toContain('from=2026-10-05');
    expect(url).toContain('to=2026-10-08');
  });

  it('refetches from the first page when the header range changes', async () => {
    const { rerender } = render(<SalesInvoices permissions={['*']} onNavigate={() => {}} from="2026-10-05" to="2026-10-08" />);
    await waitFor(() => expect(mockedApi).toHaveBeenCalledTimes(1));

    rerender(<SalesInvoices permissions={['*']} onNavigate={() => {}} from="2026-10-01" to="2026-10-08" />);
    await waitFor(() => expect(mockedApi).toHaveBeenCalledTimes(2));

    const url = String(mockedApi.mock.calls[1][0]);
    expect(url).toContain('from=2026-10-01');
    expect(url).toContain('to=2026-10-08');
    expect(url).not.toContain('from=2026-10-05');
    expect(url).not.toContain('offset=');
  });

  it("computes Today's Sales from the local calendar day, not the UTC day", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
    // 02:00 IST on 8 Oct is 20:30 UTC on 7 Oct — local and UTC calendar days differ here.
    vi.setSystemTime('2026-10-08T02:00:00+05:30');
    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    resolveWith([invoiceRow({ invoice_date: localToday })]);
    render(<SalesInvoices permissions={['*']} onNavigate={() => {}} from="2000-01-01" to={localToday} />);

    const label = await screen.findByText("Today's Sales");
    const card = label.closest('div.rounded-lg');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('1,030');
  });
});
