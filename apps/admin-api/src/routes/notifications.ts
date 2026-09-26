import { Router, type Response, type Router as RouterType } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { authenticate, type AuthenticatedRequest } from '../middleware/authorization.js';

const router: RouterType = Router();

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

export type NotificationState = {
  notification_key: string;
  read_signature: string | null;
  cleared_signature: string | null;
};

export type AppliedNotifications = {
  notifications: NotificationItem[];
  unreadCount: number;
};

// An occurrence is identified by `message|updatedAt`. Unchanged conditions keep
// the same signature, so a persisted read/clear stays matched across page
// refreshes, logout/login, device switches and server restarts. When the
// underlying condition genuinely changes (stock drops further, a new sync
// failure happens, the silver rate moves again), the signature changes and the
// item resurfaces as a genuinely new occurrence.
export function notificationSignature(item: NotificationItem): string {
  return `${item.message}|${item.updatedAt}`;
}

// Pure per-user view over the live aggregation:
// - a state whose cleared_signature equals the current signature → item is
//   excluded from the returned list (the user dismissed exactly that
//   occurrence; it stays dismissed while the condition is unchanged);
// - a state whose read_signature equals the current signature → item is
//   annotated read: true;
// - the unread count follows the established actionability rule: informational
//   items never inflate the badge.
export function applyNotificationStates(
  items: NotificationItem[],
  states: NotificationState[],
): AppliedNotifications {
  const byKey = new Map(states.map((state) => [state.notification_key, state]));
  const notifications = items
    .filter((item) => byKey.get(item.key)?.cleared_signature !== notificationSignature(item))
    .map((item) => ({
      ...item,
      read: byKey.get(item.key)?.read_signature === notificationSignature(item),
    }));
  const unreadCount = notifications.filter((item) => item.category !== 'info' && !item.read).length;
  return { notifications, unreadCount };
}

async function computeNotifications(): Promise<NotificationItem[]> {
  if (!pool) return [];
  const [failedSync, openFlags, lowStock, outstanding, lastRateChange, ordersToday] = await Promise.all([
    pool.query(
      `select count(*)::int as failed,
              (select max(created_at) from sync_logs where status = 'Failed') as last_at
       from products where status = 'Active' and shopify_sync_status = 'Failed'`,
    ),
    pool.query(`select count(*)::int as open, max(created_at) as last_at from shopify_sync_flags where status = 'Open'`),
    pool.query(
      `select count(*)::int as total,
              array_agg(name order by stock_qty - min_stock_qty asc) filter (where true) as names,
              min(stock_qty)::float8 as lowest,
              max(stock_updated_at) as last_at
       from products
       where status = 'Active' and stock_qty <= min_stock_qty`,
    ),
    pool.query(
      `select coalesce(sum(outstanding_balance), 0)::float8 as total,
              count(distinct customer_id)::int as customers,
              max(updated_at) as last_at
       from invoices where coalesce(outstanding_balance, 0) > 0 and status <> 'Cancelled'`,
    ),
    pool.query(
      `select previous_rate::float8 as previous_rate, new_rate::float8 as new_rate, created_at
       from silver_rate_history
       where created_at > now() - interval '7 days'
       order by created_at desc limit 1`,
    ),
    pool.query(
      `select count(*)::int as imported, max(created_at) as last_at
       from sync_logs
       where sync_type = 'Order' and created_at >= date_trunc('day', now())`,
    ),
  ]);

  const notifications: NotificationItem[] = [];
  const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : new Date().toISOString());

  const failedProducts = Number(failedSync.rows[0]?.failed ?? 0);
  const flags = Number(openFlags.rows[0]?.open ?? 0);
  if (failedProducts > 0) {
    notifications.push({
      key: 'shopify-sync-failed',
      category: 'critical',
      title: 'Shopify Sync Failed',
      message: `${failedProducts} product${failedProducts === 1 ? '' : 's'} failed to sync`,
      count: failedProducts,
      actionPath: 'Shopify Sync',
      updatedAt: iso(failedSync.rows[0]?.last_at),
    });
  }
  if (flags > 0) {
    notifications.push({
      key: 'shopify-sync-flags',
      category: 'critical',
      title: 'Inventory Mismatch Flagged',
      message: `${flags} sync flag${flags === 1 ? '' : 's'} need review before publishing`,
      count: flags,
      actionPath: 'Shopify Sync',
      updatedAt: iso(openFlags.rows[0]?.last_at),
    });
  }

  const lowStockTotal = Number(lowStock.rows[0]?.total ?? 0);
  if (lowStockTotal > 0) {
    const names: string[] = (lowStock.rows[0]?.names ?? []).filter(Boolean);
    const example = names[0];
    notifications.push({
      key: 'low-stock',
      category: 'warning',
      title: 'Low Stock',
      message: example
        ? `${example} at ${Number(lowStock.rows[0].lowest)} pcs — ${lowStockTotal} item${lowStockTotal === 1 ? '' : 's'} at or below minimum`
        : `${lowStockTotal} item${lowStockTotal === 1 ? '' : 's'} at or below minimum stock`,
      count: lowStockTotal,
      actionPath: 'Low Stock Alert',
      updatedAt: iso(lowStock.rows[0]?.last_at),
    });
  }

  const dueTotal = Number(outstanding.rows[0]?.total ?? 0);
  const dueCustomers = Number(outstanding.rows[0]?.customers ?? 0);
  if (dueTotal > 0) {
    notifications.push({
      key: 'payment-due',
      category: 'warning',
      title: 'Payment Due',
      message: `₹${Math.round(dueTotal).toLocaleString('en-IN')} outstanding from ${dueCustomers} customer${dueCustomers === 1 ? '' : 's'}`,
      count: dueCustomers,
      actionPath: 'Payments',
      updatedAt: iso(outstanding.rows[0]?.last_at),
    });
  }

  const rateRow = lastRateChange.rows[0];
  if (rateRow) {
    notifications.push({
      key: 'silver-rate-updated',
      category: 'info',
      title: 'Silver Rate Updated',
      message: `₹${Number(rateRow.previous_rate)} → ₹${Number(rateRow.new_rate)} / gram`,
      actionPath: 'Silver Rate',
      updatedAt: iso(rateRow.created_at),
    });
  }

  const importedToday = Number(ordersToday.rows[0]?.imported ?? 0);
  if (importedToday > 0) {
    notifications.push({
      key: 'orders-imported-today',
      category: 'info',
      title: 'Shopify Orders Imported',
      message: `${importedToday} order${importedToday === 1 ? '' : 's'} imported today`,
      count: importedToday,
      actionPath: 'Shopify Sync',
      updatedAt: iso(ordersToday.rows[0]?.last_at),
    });
  }

  return notifications;
}

// GET /api/notifications — actionable events aggregated live from operational
// tables (deliberately NOT the activity log: only items that need awareness or
// action). The live set is combined with the caller's persisted read/clear
// state (notification_states): cleared occurrences are omitted, read
// occurrences are annotated, and the actionable unread count is authoritative
// for the badge.
router.get('/api/notifications', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  try {
    const [items, statesResult] = await Promise.all([
      computeNotifications(),
      pool.query(
        'select notification_key, read_signature, cleared_signature from notification_states where user_id = $1',
        [req.auth?.userId ?? null],
      ),
    ]);
    const states: NotificationState[] = (statesResult.rows ?? []).map((row) => ({
      notification_key: row.notification_key,
      read_signature: row.read_signature,
      cleared_signature: row.cleared_signature,
    }));
    const applied = applyNotificationStates(items, states);
    res.json({ success: true, data: { ...applied, generatedAt: new Date().toISOString() } });
  } catch (error) {
    next(error);
  }
});

const keySchema = z.object({ key: z.string().min(1).max(100) });

// POST /api/notifications/read — persist "read" for the current occurrence of
// one notification. The signature is computed server-side from the live set, so
// a stored signature always matches exactly what the GET would have returned.
// Idempotent: re-reading the same occurrence overwrites the same signature;
// reading a key with no live occurrence (condition already resolved) is a
// no-op success.
router.post('/api/notifications/read', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  const userId = req.auth?.userId ?? null;
  if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
  const parsed = keySchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: 'key is required' });
  try {
    const items = await computeNotifications();
    const target = items.find((item) => item.key === parsed.data.key);
    if (target) {
      await pool.query(
        `insert into notification_states (user_id, notification_key, read_signature, read_at, updated_at)
         values ($1, $2, $3, now(), now())
         on conflict (user_id, notification_key)
         do update set read_signature = excluded.read_signature, read_at = excluded.read_at, updated_at = now()`,
        [userId, target.key, notificationSignature(target)],
      );
    }
    res.json({ success: true, data: { key: parsed.data.key } });
  } catch (error) {
    next(error);
  }
});

// POST /api/notifications/read-all — persist "read" for every currently
// generated notification. Multiple rows are written, so the upserts run inside
// one transaction.
router.post('/api/notifications/read-all', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  const userId = req.auth?.userId ?? null;
  if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
  try {
    const items = await computeNotifications();
    const client = await pool.connect();
    try {
      await client.query('begin');
      for (const item of items) {
        await client.query(
          `insert into notification_states (user_id, notification_key, read_signature, read_at, updated_at)
           values ($1, $2, $3, now(), now())
           on conflict (user_id, notification_key)
           do update set read_signature = excluded.read_signature, read_at = excluded.read_at, updated_at = now()`,
          [userId, item.key, notificationSignature(item)],
        );
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// DELETE and CLEAR share the same stored exclusion state (cleared_signature).
// Both hide the current occurrence until the underlying condition changes; a
// genuinely new occurrence (changed message|updatedAt signature) resurfaces.
// The batch migration rule forbids a new column/migration when the existing
// state model already represents deletion without ambiguity — no consumer needs
// to distinguish cleared-from-deleted, so no migration 028 is created. The
// distinction lives at the API surface: DELETE is the explicit removal verb.
export async function writeClearedState(userId: string, key: string, signature: string): Promise<void> {
  if (!pool) return;
  await pool.query(
    `insert into notification_states (user_id, notification_key, cleared_signature, cleared_at, updated_at)
     values ($1, $2, $3, now(), now())
     on conflict (user_id, notification_key)
     do update set cleared_signature = excluded.cleared_signature, cleared_at = excluded.cleared_at, updated_at = now()`,
    [userId, key, signature],
  );
}

function validKeyParam(key: unknown, res: Response): key is string {
  if (typeof key !== 'string' || key.length < 1 || key.length > 100) {
    res.status(400).json({ success: false, message: 'Invalid notification key' });
    return false;
  }
  return true;
}

// DELETE /api/notifications/:key — remove the session user's current occurrence.
router.delete('/api/notifications/:key', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  const userId = req.auth?.userId ?? null;
  if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
  const { key } = req.params;
  if (!validKeyParam(key, res)) return;
  try {
    const items = await computeNotifications();
    const target = items.find((item) => item.key === key);
    if (target) await writeClearedState(userId, target.key, notificationSignature(target));
    res.json({ success: true, data: { key } });
  } catch (error) {
    next(error);
  }
});

// DELETE /api/notifications — delete every currently generated notification.
router.delete('/api/notifications', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  const userId = req.auth?.userId ?? null;
  if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
  try {
    const items = await computeNotifications();
    const client = await pool.connect();
    try {
      await client.query('begin');
      for (const item of items) {
        await client.query(
          `insert into notification_states (user_id, notification_key, cleared_signature, cleared_at, updated_at)
           values ($1, $2, $3, now(), now())
           on conflict (user_id, notification_key)
           do update set cleared_signature = excluded.cleared_signature, cleared_at = excluded.cleared_at, updated_at = now()`,
          [userId, item.key, notificationSignature(item)],
        );
      }
      await client.query('commit');
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// POST /api/notifications/:key/clear — dismiss the current occurrence. Kept for
// backward compatibility; DELETE /:key persists the identical exclusion state.
router.post('/api/notifications/:key/clear', authenticate, async (req: AuthenticatedRequest, res, next) => {
  if (!pool) return res.status(503).json({ success: false, message: 'DATABASE_URL is not configured' });
  const userId = req.auth?.userId ?? null;
  if (!userId) return res.status(401).json({ success: false, message: 'Not authenticated' });
  const { key } = req.params;
  if (!validKeyParam(key, res)) return;
  try {
    const items = await computeNotifications();
    const target = items.find((item) => item.key === key);
    if (target) await writeClearedState(userId, target.key, notificationSignature(target));
    res.json({ success: true, data: { key } });
  } catch (error) {
    next(error);
  }
});

export { router as notificationsRouter };