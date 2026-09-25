-- Notification read/clear state (Batch 5).
--
-- Notifications themselves are live aggregations computed on demand from
-- operational tables (see apps/admin-api/src/routes/notifications.ts) — there
-- is no notification row to persist per-user state on. This table stores, per
-- user, the occurrence signature the user has read and/or cleared for each
-- stable notification key.
--
-- An occurrence signature is `message|updatedAt`; unchanged conditions keep the
-- same signature, so a persisted read/clear keeps matching across page
-- refreshes, logout/login, device switches and server restarts. When the
-- underlying condition genuinely changes, the signature changes and the item
-- resurfaces as a genuinely new occurrence.
--
-- Rows are never deleted: read and clear are state transitions, satisfying the
-- requirement that a cleared notification must never return while the
-- condition it represents persists.
CREATE TABLE IF NOT EXISTS notification_states (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notification_key text NOT NULL,
  read_signature text,
  cleared_signature text,
  read_at timestamptz,
  cleared_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, notification_key)
);

CREATE INDEX IF NOT EXISTS notification_states_user_idx
  ON notification_states (user_id);