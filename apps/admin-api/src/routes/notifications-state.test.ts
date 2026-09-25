import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyNotificationStates,
  notificationSignature,
  type NotificationItem,
  type NotificationState,
} from './notifications.js';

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

function state(key: string, read: string | null, cleared: string | null): NotificationState {
  return { notification_key: key, read_signature: read, cleared_signature: cleared };
}

// ---- notificationSignature: occurrence identity ----

test('notificationSignature — identical occurrences share a signature', () => {
  const a = item('low-stock', { message: 'Ring at 2 pcs — 3 items', updatedAt: '2026-01-01T00:00:00.000Z' });
  const b = item('low-stock', { message: 'Ring at 2 pcs — 3 items', updatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(notificationSignature(a), notificationSignature(b));
});

test('notificationSignature — a changed condition changes the signature', () => {
  const a = item('low-stock', { message: 'Ring at 2 pcs', updatedAt: '2026-01-01T00:00:00.000Z' });
  const b = item('low-stock', { message: 'Ring at 1 pcs', updatedAt: '2026-01-01T00:00:00.000Z' });
  const c = item('low-stock', { message: 'Ring at 2 pcs', updatedAt: '2026-01-01T00:00:00.001Z' });
  assert.notEqual(notificationSignature(a), notificationSignature(b));
  assert.notEqual(notificationSignature(a), notificationSignature(c));
});

// ---- applyNotificationStates: per-user read/clear view ----

test('applyNotificationStates — all items unread by default; info never inflates the badge', () => {
  const items = [item('low-stock'), item('payment-due', { category: 'critical' }), item('rate', { category: 'info' })];
  const { notifications, unreadCount } = applyNotificationStates(items, []);
  assert.equal(notifications.length, 3);
  assert.ok(notifications.every((n) => n.read === false));
  assert.equal(unreadCount, 2); // critical + warning only
});

test('applyNotificationStates — matching read signature marks exactly that key read', () => {
  const lowStock = item('low-stock');
  const paymentDue = item('payment-due', { category: 'critical' });
  const { notifications, unreadCount } = applyNotificationStates(
    [lowStock, paymentDue],
    [state('low-stock', notificationSignature(lowStock), null)],
  );
  assert.equal(notifications.length, 2);
  assert.equal(notifications[0]?.read, true);
  assert.equal(notifications[1]?.read, false);
  assert.equal(unreadCount, 1); // only payment-due remains actionable-unread
});

test('applyNotificationStates — matching cleared signature removes the item from the list', () => {
  const lowStock = item('low-stock');
  const { notifications, unreadCount } = applyNotificationStates(
    [lowStock],
    [state('low-stock', null, notificationSignature(lowStock))],
  );
  assert.equal(notifications.length, 0);
  assert.equal(unreadCount, 0);
});

test('applyNotificationStates — a genuinely new occurrence resurfaces after clear', () => {
  const clearedOccurrence = item('low-stock', { message: 'Ring at 2 pcs', updatedAt: '2026-01-01T00:00:00.000Z' });
  const newOccurrence = item('low-stock', { message: 'Ring at 1 pcs', updatedAt: '2026-01-01T00:00:00.001Z' });
  const { notifications, unreadCount } = applyNotificationStates(
    [newOccurrence],
    [state('low-stock', null, notificationSignature(clearedOccurrence))],
  );
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.read, false);
  assert.equal(unreadCount, 1);
});

test('applyNotificationStates — cleared state never leaks across keys or users (key-scoped rows)', () => {
  const lowStock = item('low-stock');
  const paymentDue = item('payment-due', { category: 'critical' });
  const { notifications, unreadCount } = applyNotificationStates(
    [lowStock, paymentDue],
    [state('low-stock', null, notificationSignature(lowStock))],
  );
  assert.deepEqual(
    notifications.map((n) => n.key),
    ['payment-due'],
  );
  assert.equal(unreadCount, 1);
});

// ---- source-level regression guards ----

const notificationsSource = readFileSync(join(import.meta.dirname, 'notifications.ts'), 'utf-8');
const migrationSource = readFileSync(
  join(import.meta.dirname, '../../../../infra/postgres/migrations/027_notification_states.sql'),
  'utf-8',
);

test('migration 027 — notification_states persists per-user read/clear state', () => {
  assert.match(migrationSource, /CREATE TABLE IF NOT EXISTS notification_states/);
  assert.match(migrationSource, /user_id uuid NOT NULL REFERENCES users\(id\) ON DELETE CASCADE/);
  assert.match(migrationSource, /notification_key text NOT NULL/);
  assert.match(migrationSource, /read_signature text/);
  assert.match(migrationSource, /cleared_signature text/);
  assert.match(migrationSource, /PRIMARY KEY \(user_id, notification_key\)/);
});

test('migration 027 — state rows are transitions, never deleted', () => {
  // No SQL DELETE (or destructive TRUNCATE / DROP) statement in the migration;
  // read/clear are state transitions only.
  assert.doesNotMatch(migrationSource, /^\s*delete\s+from/im);
  assert.doesNotMatch(migrationSource, /truncate|drop\s+table/i);
});

test('GET /api/notifications — read state is scoped to the session user', () => {
  assert.match(notificationsSource, /from notification_states where user_id = \$1/);
  assert.match(notificationsSource, /req\.auth\?\.userId/);
  // The user identity must come from the session, never from a client parameter.
  assert.doesNotMatch(notificationsSource, /req\.body\.userId|req\.params\.userId|req\.query\.userId/);
});

test('GET /api/notifications — cleared occurrences are excluded, reads are annotated', () => {
  assert.match(notificationsSource, /cleared_signature !== notificationSignature\(item\)/);
  assert.match(notificationsSource, /read: byKey\.get\(item\.key\)\?\.read_signature === notificationSignature\(item\)/);
  assert.match(notificationsSource, /applyNotificationStates\(items, states\)/);
});

test('low-stock occurrence identity — stable source timestamp, never a fresh clock read', () => {
  // Regression: updatedAt: new Date().toISOString() made the low-stock
  // signature change on every poll, so a read notification reappeared as
  // unread after every refresh and after logout/login.
  assert.match(notificationsSource, /max\(stock_updated_at\) as last_at/);
  assert.match(notificationsSource, /updatedAt: iso\(lowStock\.rows\[0\]\?\.last_at\)/);
  assert.doesNotMatch(notificationsSource, /updatedAt: new Date\(\)\.toISOString\(\)/);
});

test('read / read-all / clear endpoints — registered, authenticated, server-computed signatures, idempotent upserts', () => {
  assert.match(notificationsSource, /router\.post\('\/api\/notifications\/read'/);
  assert.match(notificationsSource, /router\.post\('\/api\/notifications\/read-all'/);
  assert.match(notificationsSource, /router\.post\('\/api\/notifications\/:key\/clear'/);
  assert.match(notificationsSource, /on conflict \(user_id, notification_key\)/);
  assert.match(notificationsSource, /const target = items\.find\(\(item\) => item\.key ===/);
  // State writes require a real authenticated user (dev-mode anonymous access
  // must not create orphaned FK-violating rows).
  assert.match(notificationsSource, /if \(!userId\) return res\.status\(401\)/);
});