import { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, Trash2 } from 'lucide-react';
import { api } from '../lib/api';

export type NotificationCategory = 'critical' | 'warning' | 'info';

export type NotificationItem = {
  key: string;
  category: NotificationCategory;
  title: string;
  message: string;
  count?: number;
  actionPath?: string;
  updatedAt: string;
  read?: boolean;
};

const POLL_INTERVAL_MS = 60_000;

const CATEGORY_DOT: Record<NotificationCategory, string> = {
  critical: 'bg-red-500',
  warning: 'bg-orange-400',
  info: 'bg-violet-500',
};

type NotificationResponse = { notifications: NotificationItem[]; unreadCount: number; generatedAt: string };

export function relativeTime(iso: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

// Read/clear authority lives on the server (notification_states), keyed by the
// session user. The GET response is authoritative: cleared occurrences are
// already omitted, read occurrences are annotated, and unreadCount drives the
// badge. The client never persists state to localStorage, so read/clear state
// survives page refresh, logout/login, device switches and server restarts.
export function useNotifications() {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);

  const refresh = useCallback(async () => {
    try {
      const data = await api<NotificationResponse>('/api/notifications');
      setItems(data.notifications ?? []);
      setUnreadCount(data.unreadCount ?? 0);
    } catch {
      // Transient (API cold start / logged out) — next poll or open retries.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  // Mutations await the server response and then refetch the authoritative
  // server state: the UI never optimistically reinserts stale objects, and a
  // failed request leaves the list unchanged (no false success).
  const markAllRead = useCallback(async () => {
    await api('/api/notifications/read-all', { method: 'POST' });
    await refresh();
  }, [refresh]);

  const markRead = useCallback(async (item: NotificationItem) => {
    await api('/api/notifications/read', { method: 'POST', body: JSON.stringify({ key: item.key }) });
    await refresh();
  }, [refresh]);

  const deleteNotification = useCallback(async (item: NotificationItem) => {
    await api(`/api/notifications/${encodeURIComponent(item.key)}`, { method: 'DELETE' });
    await refresh();
  }, [refresh]);

  const deleteAll = useCallback(async () => {
    await api('/api/notifications', { method: 'DELETE' });
    await refresh();
  }, [refresh]);

  return { items, refresh, markAllRead, markRead, deleteNotification, deleteAll, unreadCount };
}

export function NotificationRow({ item, onClick, onDelete }: { item: NotificationItem; onClick?: () => void; onDelete?: (item: NotificationItem) => void }) {
  return (
    <div className="group flex w-full items-start gap-3 border-b border-slate-100 px-4 py-3 text-left transition last:border-b-0 hover:bg-slate-50">
      <button type="button" onClick={onClick} aria-label={item.title} className="flex min-w-0 flex-1 items-start gap-3 text-left">
        <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${item.read ? 'bg-slate-300' : CATEGORY_DOT[item.category]}`} />
        <span className="min-w-0 flex-1">
          <span className={`flex items-center justify-between gap-2 text-[11px] font-bold ${unreadColor(item.category)}`}>{item.title}</span>
          <span className="mt-0.5 block truncate text-[11px] text-slate-600">{item.message}</span>
          <span className="mt-0.5 block text-[9px] font-semibold uppercase tracking-wider text-slate-400">{relativeTime(item.updatedAt)}</span>
        </span>
      </button>
      {onDelete && (
        <button
          type="button"
          onClick={() => onDelete(item)}
          aria-label={`Delete ${item.title}`}
          title="Delete"
          className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full text-slate-300 transition hover:bg-red-50 hover:text-red-600"
        >
          <Trash2 size={13} />
        </button>
      )}
    </div>
  );
}

function unreadColor(category: NotificationCategory): string {
  if (category === 'critical') return 'text-red-600';
  if (category === 'warning') return 'text-orange-500';
  return 'text-violet-600';
}

export default function NotificationCenter({ onNavigate }: { onNavigate: (view: string) => void }) {
  const { items, refresh, markAllRead, markRead, deleteNotification, deleteAll, unreadCount } = useNotifications();
  const [open, setOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  function toggle() {
    if (!open) void refresh();
    setOpen(!open);
  }

  function openItem(item: NotificationItem) {
    void markRead(item).catch(() => undefined);
    setOpen(false);
    onNavigate(item.actionPath || 'Notifications');
  }

  async function remove(item: NotificationItem) {
    if (busyAction) return;
    setBusyAction(item.key);
    setActionError(null);
    try {
      await deleteNotification(item);
    } catch {
      setActionError('Delete failed — try again.');
    } finally {
      setBusyAction(null);
    }
  }

  async function removeAll() {
    if (busyAction || items.length === 0) return;
    if (!window.confirm(`Delete all ${items.length} notification${items.length === 1 ? '' : 's'}? This cannot be undone.`)) return;
    setBusyAction('all');
    setActionError(null);
    try {
      await deleteAll();
    } catch {
      setActionError('Delete all failed — try again.');
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <button onClick={toggle} aria-label="Notifications" className="relative grid h-8 w-8 place-items-center rounded-full text-slate-600 transition hover:bg-slate-100">
        <Bell size={16} />
        {unreadCount > 0 && (
          <span className="absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-500 px-1 text-[9px] font-bold leading-none text-white">{unreadCount > 9 ? '9+' : unreadCount}</span>
        )}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-11 z-50 w-80 overflow-hidden rounded-xl border border-slate-100 bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
              <p className="text-xs font-bold">Notifications</p>
              <div className="flex items-center gap-2">
                <button onClick={() => { void markAllRead().catch(() => undefined); }} className="text-[10px] font-bold text-[#6f39bd] hover:text-[#5419b5]">Mark all read</button>
                {items.length > 0 && (
                  <button onClick={() => { void removeAll(); }} disabled={busyAction !== null} className="text-[10px] font-bold text-red-500 hover:text-red-700 disabled:opacity-50">Delete all</button>
                )}
              </div>
            </div>
            <div className="max-h-96 overflow-y-auto">
              {items.length === 0
                ? <p className="px-4 py-8 text-center text-[11px] text-slate-400">You're all caught up.</p>
                : items.map((item) => (
                    <NotificationRow
                      key={item.key}
                      item={item}
                      onClick={() => openItem(item)}
                      onDelete={(target) => { void remove(target); }}
                    />
                  ))}
            </div>
            {actionError && (
              <p role="alert" className="border-t border-red-100 bg-red-50 px-4 py-1.5 text-[10px] font-semibold text-red-600">{actionError}</p>
            )}
            <button onClick={() => { setOpen(false); onNavigate('Notifications'); }} className="block w-full border-t border-slate-100 py-2.5 text-center text-[10px] font-bold text-[#6f39bd] transition hover:bg-purple-50">
              View All Notifications →
            </button>
          </div>
        </>
      )}
    </div>
  );
}