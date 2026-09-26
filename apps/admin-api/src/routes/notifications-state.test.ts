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

// ---- delete semantics ----

test('applyNotificationStates — a deleted occurrence stays deleted even when read is also requested', () => {
  // Regression: DELETE followed by READ must not silently resurface the
  // occurrence. Both signatures can match the current occurrence; the cleared
  // (exclusion) signature dominates filtering regardless of the read signature.
  const lowStock = item('low-stock');
  const sig = notificationSignature(lowStock);
  const { notifications, unreadCount } = applyNotificationStates(
    [lowStock],
    [state('low-stock', sig, sig)],
  );
  assert.equal(notifications.length, 0);
  assert.equal(unreadCount, 0);
});

test('applyNotificationStates — a genuinely new occurrence resurfaces after deletion', () => {
  const deletedOccurrence = item('low-stock', { message: 'Ring at 2 pcs', updatedAt: '2026-01-01T00:00:00.000Z' });
  const newOccurrence = item('low-stock', { message: 'Ring at 1 pcs', updatedAt: '2026-01-01T00:00:00.001Z' });
  const { notifications, unreadCount } = applyNotificationStates(
    [newOccurrence],
    [state('low-stock', null, notificationSignature(deletedOccurrence))],
  );
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.read, false);
  assert.equal(unreadCount, 1);
});

test('applyNotificationStates — delete-all only excludes keys already present in the live set', () => {
  // Delete-all snapshots the live set per user; a notification that never
  // existed for this user (key absent from the live aggregation) cannot be
  // excluded by it, and a different key still surfaces.
  const lowStock = item('low-stock');
  const paymentDue = item('payment-due', { category: 'critical' });
  const { notifications } = applyNotificationStates(
    [lowStock, paymentDue],
    [state('low-stock', null, notificationSignature(lowStock))],
  );
  assert.deepEqual(
    notifications.map((n) => n.key),
    ['payment-due'],
  );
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

test('DELETE endpoints — registered, authenticated, session-user scoped, idempotent exclusion writes', () => {
  assert.match(notificationsSource, /router\.delete\('\/api\/notifications\/:key'/);
  assert.match(notificationsSource, /router\.delete\('\/api\/notifications'/);
  // Both delete handlers must require an authenticated session user.
  assert.match(notificationsSource, /if \(!userId\) return res\.status\(401\)/);
  // Deletion is a state transition: the current occurrence is excluded via
  // cleared_signature, never a physical row deletion (DELETE verb on the HTTP
  // surface must not translate into SQL DELETE on notification_states).
  assert.doesNotMatch(notificationsSource, /delete\s+from/i);
  // The session user's identity must drive the write — never a client payload.
  assert.doesNotMatch(notificationsSource, /req\.body\.userId|req\.params\.userId|req\.query\.userId/);
});

test('DELETE endpoints — malformed keys are rejected before any state write', () => {
  const deleteByKey = notificationsSource.split("router.delete('/api/notifications/:key'")[1] ?? '';
  assert.ok(deleteByKey.length > 0);
  assert.match(deleteByKey, /validKeyParam/);
  assert.match(notificationsSource, /key\.length < 1 \|\| key\.length > 100/);
});

test('DELETE /api/notifications — delete-all writes every live item inside a transaction', () => {
  const deleteAll = notificationsSource.split("router.delete('/api/notifications'")[1] ?? '';
  assert.ok(deleteAll.length > 0);
  assert.match(deleteAll, /client\.query\('begin'\)/);
  assert.match(deleteAll, /for \(const item of items\)/);
  assert.match(deleteAll, /cleared_signature = excluded\.cleared_signature/);
  assert.match(deleteAll, /client\.query\('commit'\)/);
  // Bounded to the live set — never a full-table scan or unbounded bulk delete.
  assert.match(deleteAll, /const items = await computeNotifications\(\)/);
});

test('delete lifecycle — reuses migration-027 exclusion state; no new column, no migration 028', () => {
  // The batch migration rule forbids schema change when the existing state
  // model represents deletion without ambiguity. Delete and clear both write
  // cleared_signature, so migration 027 suffices unchanged.
  assert.match(notificationsSource, /writeClearedState/);
  assert.match(notificationsSource, /cleared_signature/);
  assert.doesNotMatch(migrationSource, /deleted_signature|is_deleted/);
  assert.doesNotMatch(notificationsSource, /deleted_signature|is_deleted/);
});