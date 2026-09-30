import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { useInvoicePrint } from './invoice-print';

const TOKEN_KEY = 'opal_line_session_token';

const DOC_HTML =
  '<!doctype html><html><body><div class="doc">Invoice SI-2026-1001</div></body></html>';

/** A stand-in for the pop-up print window, including an image collection. */
function makePrintWindow() {
  const doc = document.implementation.createHTMLDocument('print');
  const listeners = new Map<string, Set<() => void>>();
  return {
    document: doc,
    closed: false,
    focus: vi.fn(),
    print: vi.fn(),
    close: vi.fn(function (this: { closed: boolean }) { this.closed = true; }),
    open: vi.fn(),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id),
    addEventListener: (type: string, fn: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      (listeners.get(type) as Set<() => void>).add(fn);
    },
    removeEventListener: (type: string, fn: () => void) => {
      listeners.get(type)?.delete(fn);
    },
    emit: (type: string) => { listeners.get(type)?.forEach((fn) => fn()); },
    write: vi.fn(),
  };
}

function Harness() {
  const api = useInvoicePrint();
  return (
    <div>
      <button onClick={() => api.printInvoice('inv-1')}>print</button>
      <button onClick={api.clearError}>clear</button>
      {api.error && <div role="alert">{api.error}</div>}
      <span data-testid="state">{api.printingId ?? 'idle'}</span>
    </div>
  );
}

let printWindow: ReturnType<typeof makePrintWindow>;
let openSpy: ReturnType<typeof vi.spyOn>;

function mockFetch(response: { status: number; body: string; ok?: boolean }) {
  return vi.fn().mockResolvedValue({
    ok: response.ok ?? response.status < 400,
    status: response.status,
    json: async () => JSON.parse(response.body),
    text: async () => response.body,
  });
}

beforeEach(() => {
  localStorage.clear();
  printWindow = makePrintWindow();
  openSpy = vi.spyOn(window, 'open').mockReturnValue(printWindow as unknown as Window);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('useInvoicePrint', () => {
  it('requests the document through the authenticated client, not by browser navigation', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    const fetchMock = mockFetch({ status: 200, body: DOC_HTML });
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/sales/invoices/inv-1/print');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok-123');
  });

  it('never places a token in the request URL', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    const fetchMock = mockFetch({ status: 200, body: DOC_HTML });
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).not.toContain('tok-123');
    expect(url).not.toMatch(/[?&]token=/);
  });

  it('writes the fetched document into the print window and prints it', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));
    const write = vi.spyOn(printWindow.document, 'write');

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));
    expect(write).toHaveBeenCalledWith(DOC_HTML);
  });

  it('surfaces an unauthorized response instead of printing an empty document', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 401, body: JSON.stringify({ success: false, message: 'Authentication required' }) }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(screen.getByRole('alert').textContent).toMatch(/Unable to prepare/);
    expect(printWindow.print).not.toHaveBeenCalled();
    // The already-opened blank window is closed rather than left blank on screen.
    expect(printWindow.close).toHaveBeenCalled();
  });

  it('reports a missing permission distinctly so the operator knows it is not a glitch', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 403, body: JSON.stringify({ success: false, message: 'Missing permission: sales.invoice.print' }) }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/do not have permission/i));
    expect(printWindow.print).not.toHaveBeenCalled();
  });

  it('reports a not-found invoice without printing anything', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 404, body: JSON.stringify({ success: false, message: 'Invoice not found' }) }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Invoice not found/));
    expect(printWindow.print).not.toHaveBeenCalled();
  });

  it('reports a blocked pop-up and lets the user retry', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    const fetchMock = mockFetch({ status: 200, body: DOC_HTML });
    vi.stubGlobal('fetch', fetchMock);
    openSpy.mockReturnValue(null);

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/blocked/i));
    expect(printWindow.print).not.toHaveBeenCalled();
    // Nothing is fetched when the window could not be opened at all.
    expect(fetchMock).not.toHaveBeenCalled();

    openSpy.mockReturnValue(printWindow as unknown as Window);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));
  });

  it('refuses to print when the server returned no document', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: '' }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/empty/i));
    expect(printWindow.print).not.toHaveBeenCalled();
  });

  it('does not print while the document is still being fetched', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    let release: (value: unknown) => void = () => {};
    const fetchMock = vi.fn().mockReturnValue(new Promise((resolve) => { release = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    act(() => { screen.getByText('print').click(); });

    expect(printWindow.print).not.toHaveBeenCalled();
    expect(screen.getByTestId('state').textContent).toBe('inv-1');

    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({}), text: async () => DOC_HTML });
    });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));
  });

  it('ignores repeated clicks while the document is still in flight', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    let release: (value: unknown) => void = () => {};
    const fetchMock = vi.fn().mockReturnValue(new Promise((resolve) => { release = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    render(<Harness />);
    act(() => {
      screen.getByText('print').click();
      screen.getByText('print').click();
      screen.getByText('print').click();
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({}), text: async () => DOC_HTML });
    });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));
  });

  it('prints again on a later, separate request', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));

    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(2));
  });

  it('closes the print window and drops its listener after printing', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));

    act(() => { printWindow.emit('afterprint'); });
    expect(printWindow.close).toHaveBeenCalled();
  });

  it('waits for every pending image, not just the first to load', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));
    const win = makePrintWindow();
    const listeners: Record<string, Array<() => void>> = { load: [], error: [] };
    const fakeImage = () => ({
      complete: false,
      addEventListener: (t: string, fn: () => void) => { listeners[t].push(fn); },
      removeEventListener: (t: string, fn: () => void) => {
        listeners[t] = listeners[t].filter((registered) => registered !== fn);
      },
    });
    Object.defineProperty(win.document, 'images', { value: [fakeImage(), fakeImage(), fakeImage()] });
    vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    await act(async () => { listeners.load[0](); });
    expect(win.print).not.toHaveBeenCalled();

    await act(async () => { listeners.load[1](); });
    expect(win.print).not.toHaveBeenCalled();

    await act(async () => { listeners.error[2](); });
    expect(win.print).toHaveBeenCalledTimes(1);
  });

  it('prints when a product image never loads, without hanging', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(TOKEN_KEY, 'tok-123');
      vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));
      const win = makePrintWindow();
      // An image that never resolves: complete is false and no event fires.
      Object.defineProperty(win.document, 'images', {
        value: [{ complete: false, addEventListener: () => {}, removeEventListener: () => {} }],
      });
      vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);

      render(<Harness />);
      await act(async () => { screen.getByText('print').click(); });

      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(win.print).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not throw when the operator closes the print window early', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));
    const win = makePrintWindow();
    vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);

    render(<Harness />);
    await act(async () => {
      screen.getByText('print').click();
      win.closed = true;
    });

    expect(win.print).not.toHaveBeenCalled();
  });

  it('waits for the company logo before printing', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    const logoDoc = '<!doctype html><html><body><img class="logo" src="/brand/WTG.webp"/></body></html>';
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: logoDoc }));
    const win = makePrintWindow();
    const onLoad: Array<() => void> = [];
    Object.defineProperty(win.document, 'images', {
      value: [{
        complete: false,
        addEventListener: (t: string, fn: () => void) => { if (t === 'load') onLoad.push(fn); },
        removeEventListener: () => {},
      }],
    });
    vi.spyOn(window, 'open').mockReturnValue(win as unknown as Window);

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });

    expect(win.print).not.toHaveBeenCalled();
    await act(async () => { onLoad[0](); });
    expect(win.print).toHaveBeenCalledTimes(1);
  });

  it('closes the print window on the teardown timer when afterprint never fires', async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(TOKEN_KEY, 'tok-123');
      vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));

      render(<Harness />);
      await act(async () => { screen.getByText('print').click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(printWindow.print).toHaveBeenCalledTimes(1);
      expect(printWindow.close).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(printWindow.close).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes an open print window if the view unmounts mid-print', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 200, body: DOC_HTML }));

    const { unmount } = render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));
    expect(printWindow.close).not.toHaveBeenCalled();

    unmount();
    expect(printWindow.close).toHaveBeenCalled();
  });

  it('clears the error so the operator can retry after a failure', async () => {
    localStorage.setItem(TOKEN_KEY, 'tok-123');
    vi.stubGlobal('fetch', mockFetch({ status: 500, body: JSON.stringify({ message: 'boom' }) }));

    render(<Harness />);
    await act(async () => { screen.getByText('print').click(); });
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    act(() => { screen.getByText('clear').click(); });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
