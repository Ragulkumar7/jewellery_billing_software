import { useState } from 'react';
import { Bell } from 'lucide-react';
import { NotificationRow, useNotifications, type NotificationItem } from '@/components/NotificationCenter';
import { EmptyState, Panel } from '@/components/ui';

const SECTIONS = [
  { category: 'critical' as const, title: 'Critical', hint: 'Needs immediate attention' },
  { category: 'warning' as const, title: 'Warning', hint: 'Action recommended soon' },
  { category: 'info' as const, title: 'Information', hint: 'Worth knowing' },
];

export default function NotificationsView() {
  const { items, markAllRead, deleteNotification, deleteAll } = useNotifications();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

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
    <div className="space-y-3">
      <Panel title="All Notifications" icon={Bell}>
        <div className="mb-2 flex items-center justify-between gap-3">
          <p className="text-[10px] font-semibold text-slate-400">Live system events requiring awareness or action — distinct from the Activity Log, which records everything. Read and deleted state is stored server-side and survives logout/login.</p>
          {items.length > 0 && (
            <div className="flex shrink-0 items-center gap-2">
              <button onClick={() => { void markAllRead().catch(() => undefined); }} className="rounded-md border border-slate-200 px-2.5 py-1 text-[10px] font-bold text-[#6f39bd] transition hover:border-[#cab4f3] hover:bg-purple-50">Mark all read</button>
              <button onClick={() => { void removeAll(); }} disabled={busyAction !== null} className="rounded-md border border-red-200 px-2.5 py-1 text-[10px] font-bold text-red-500 transition hover:border-red-300 hover:bg-red-50 disabled:opacity-50">Delete all</button>
            </div>
          )}
        </div>
        {actionError && (
          <p role="alert" className="mb-2 rounded-md border border-red-100 bg-red-50 px-3 py-1.5 text-[10px] font-semibold text-red-600">{actionError}</p>
        )}
        {items.length === 0 ? (
          <EmptyState message="No notifications right now." />
        ) : (
          <div className="space-y-5 pt-2">
            {SECTIONS.map(({ category, title, hint }) => {
              const sectionItems = items.filter((item) => item.category === category);
              if (sectionItems.length === 0) return null;
              return (
                <section key={category}>
                  <header className="mb-1.5 flex items-baseline gap-2">
                    <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">{title}</h3>
                    <span className="text-[9px] text-slate-400">{hint}</span>
                  </header>
                  <div className="overflow-hidden rounded-lg border border-slate-100">
                    {sectionItems.map((item) => <NotificationRow key={item.key} item={item} onDelete={(target) => { void remove(target); }} />)}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </Panel>
    </div>
  );
}