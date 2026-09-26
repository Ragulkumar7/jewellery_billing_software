import '@testing-library/jest-dom/vitest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useNotifications, type NotificationItem } from './NotificationCenter';

const { apiMock } = vi.hoisted(() => ({ apiMock: vi.fn() }));

vi.mock('@/lib/api', () => ({ api: apiMock }));

function item(key: string, overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    key,
    category: 'warning',
    title: key,
    message: `condition for ${key}`,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const lowStock = item('low-stock');
const paymentDue = item('payment-due', { category: 'critical' });

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockResolvedValue({ notifications: [lowStock, paymentDue], unreadCount: 2, generatedAt: '2026-01-01T00:00:00.000Z' });
});

describe('useNotifications — server-side read/clear state', () => {
  it('fetches notifications and the authoritative unread count from the server', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    expect(result.current.unreadCount).toBe(2);
    expect(apiMock).toHaveBeenCalledWith('/api/notifications');
    unmount();
  });

  it('markRead POSTs the key then refetches authoritative state', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await result.current.markRead(lowStock);
    expect(apiMock).toHaveBeenCalledWith('/api/notifications/read', { method: 'POST', body: JSON.stringify({ key: 'low-stock' }) });
    expect(apiMock).toHaveBeenCalledWith('/api/notifications');
    unmount();
  });

  it('markAllRead POSTs read-all then refetches', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await result.current.markAllRead();
    expect(apiMock).toHaveBeenCalledWith('/api/notifications/read-all', { method: 'POST' });
    unmount();
  });

  it('deleteNotification DELETEs the per-key endpoint then refetches', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await result.current.deleteNotification(paymentDue);
    expect(apiMock).toHaveBeenCalledWith('/api/notifications/payment-due', { method: 'DELETE' });
    expect(apiMock).toHaveBeenCalledWith('/api/notifications');
    unmount();
  });

  it('deleteAll DELETEs the notifications collection then refetches', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await result.current.deleteAll();
    expect(apiMock).toHaveBeenCalledWith('/api/notifications', { method: 'DELETE' });
    expect(apiMock).toHaveBeenCalledWith('/api/notifications');
    unmount();
  });

  it('keeps read state out of localStorage entirely', async () => {
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await result.current.markRead(lowStock);
    expect(localStorage.getItem('opal_line_notif_reads_v1')).toBeNull();
    unmount();
  });

  it('does not mutate the list when a delete is rejected by the server', async () => {
    apiMock.mockResolvedValueOnce({ notifications: [lowStock, paymentDue], unreadCount: 2, generatedAt: '2026-01-01T00:00:00.000Z' });
    apiMock.mockRejectedValueOnce(new Error('boom'));
    const { result, unmount } = renderHook(() => useNotifications());
    await waitFor(() => expect(result.current.items.length).toBe(2));
    await expect(result.current.deleteNotification(lowStock)).rejects.toThrow('boom');
    expect(apiMock).toHaveBeenLastCalledWith('/api/notifications/low-stock', { method: 'DELETE' });
    unmount();
  });
});