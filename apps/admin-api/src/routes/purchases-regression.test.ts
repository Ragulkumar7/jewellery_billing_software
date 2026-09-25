import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const purchasesSource = readFileSync(join(import.meta.dirname, "purchases.ts"), "utf-8");
const migration025 = readFileSync(join(import.meta.dirname, "../../../../infra/postgres/migrations/025_batch1_hardening.sql"), "utf-8");

// Batch 1 Part E regression guard: the Purchase Return Cancel action must be
// gated on the registered purchase.return.cancel permission (mirroring
// purchase.return.approve), and migration 025 must register + grant that key.
test("B1 regression: return status route maps Cancel to purchase.return.cancel", () => {
  assert.match(
    purchasesSource,
    /const perm = action === "Approve" \? "purchase\.return\.approve" : "purchase\.return\.cancel";/,
    "The Cancel action must use purchase.return.cancel (not purchase.order.cancel)",
  );
});

test("B1 regression: migration 025 registers purchase.return.cancel and grants it", () => {
  assert.match(
    migration025,
    /\('purchase\.return\.cancel','Purchases','return','cancel'\)/,
    "Migration 025 must register the purchase.return.cancel permission key",
  );
  assert.match(
    migration025,
    /'Master Admin', 'Manager', 'Purchase User'/,
    "Migration 025 must grant the key to the Purchases-capable roles",
  );
});