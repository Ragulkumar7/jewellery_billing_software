import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { env } from "../config/index.js";
import { DEFAULT_BULK_BATCH_SIZE, generateMissingBarcodes, nextBarcode } from "./barcode-generate.js";
import { formatBarcode, isGeneratedBarcode } from "./barcode.js";

const CONCURRENCY = 12;
const BULK_ROWS = 5;

const databaseUrl = env.DATABASE_URL;
const dbTest = databaseUrl ? test : test.skip;

let pool: Pool;

before(async () => {
  pool = new Pool({ connectionString: databaseUrl, max: CONCURRENCY + 4 });
});

after(async () => {
  await pool?.end();
});

function testSku(label: string): string {
  return `BC-TEST-${label}-${randomUUID()}`;
}

async function ignoreRollbackFailure(client: PoolClient): Promise<void> {
  await client.query("rollback").catch(() => undefined);
}

async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const value = await fn(client);
    await ignoreRollbackFailure(client);
    return value;
  } finally {
    client.release();
  }
}

function createBarrier(count: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived === count) open();
    await gate;
  };
}

dbTest("barcode-generate: the allocator reads from the database sequence", async () => {
  await withTransaction(async (client) => {
    const first = await nextBarcode(client);
    const second = await nextBarcode(client);
    assert.equal(isGeneratedBarcode(first), true, `${first} must be a generated barcode`);
    assert.equal(isGeneratedBarcode(second), true, `${second} must be a generated barcode`);
    assert.notEqual(first, second, "two allocations must differ");
  });
});

dbTest("barcode-generate: allocation matches the TS formatter exactly", async () => {
  await withTransaction(async (client) => {
    const { rows } = await client.query("select last_value, is_called from product_barcode_seq");
    assert.equal(rows[0].is_called, true, "the sequence must have been consumed");
    // pg hands bigint back as a string, so convert before formatting rather
    // than parsing it as a JS number, which would lose precision at the top of
    // the 9-digit namespace.
    const lastValue = BigInt(rows[0].last_value as string);
    const allocated = await nextBarcode(client);
    assert.equal(allocated.length, 12);
    assert.equal(allocated.startsWith("OPL"), true);
    assert.equal(
      allocated,
      formatBarcode(lastValue + 1n),
      "the database-generated value must be exactly what formatBarcode would produce for that sequence number",
    );
  });
});

dbTest("barcode-generate: concurrent transactions never collide", async () => {
  const barrier = createBarrier(CONCURRENCY);
  const clients = await Promise.all(Array.from({ length: CONCURRENCY }, () => pool.connect()));
  try {
    const allocated = await Promise.all(
      clients.map(async (client, index) => {
        await client.query("begin");
        const barcode = await nextBarcode(client);
        await client.query("insert into products (sku, name) values ($1, $2)", [testSku(`race-${index}`), "barcode race"]);
        await barrier();
        return barcode;
      }),
    );

    const distinct = new Set(allocated);
    assert.equal(distinct.size, CONCURRENCY, `expected ${CONCURRENCY} distinct barcodes, got ${distinct.size}: ${[...distinct].join(", ")}`);
    for (const barcode of allocated) {
      assert.equal(isGeneratedBarcode(barcode), true, `${barcode} must be a generated barcode`);
    }
  } finally {
    for (const client of clients) {
      await ignoreRollbackFailure(client);
      client.release();
    }
  }
});

dbTest("barcode-generate: a rolled-back allocation burns its number instead of reusing it", async () => {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const burned = await nextBarcode(client);
    await client.query("rollback");

    await client.query("begin");
    const next = await nextBarcode(client);
    assert.notEqual(next, burned, "a rolled-back barcode must never be handed out again");
    const { rows } = await client.query("select count(*)::int as n from products where barcode = $1", [burned]);
    assert.equal(rows[0].n, 0);
  } finally {
    await ignoreRollbackFailure(client);
    client.release();
  }
});

dbTest("barcode-generate: the unique index is the final backstop", async () => {
  await withTransaction(async (client) => {
    const shared = `BCTESTDUP${randomUUID().slice(0, 8).toUpperCase()}`;
    await client.query("insert into products (sku, name, barcode) values ($1, $2, $3)", [testSku("dup-a"), "dup a", shared]);
    await client.query("savepoint before_dup");
    await assert.rejects(
      client.query("insert into products (sku, name, barcode) values ($1, $2, $3)", [testSku("dup-b"), "dup b", shared]),
      (error: { code?: string }) => error.code === "23505",
      "a duplicate barcode must raise a unique violation",
    );
    await client.query("rollback to savepoint before_dup");
  });
});

dbTest("barcode-generate: the format constraint rejects everything the API rejects", async () => {
  const rejected = ["lower", "has space", `tab${String.fromCharCode(9)}inside`, "punc-uation", "A".repeat(33)];
  await withTransaction(async (client) => {
    for (const value of rejected) {
      await client.query("savepoint before_invalid");
      await assert.rejects(
        client.query("insert into products (sku, name, barcode) values ($1, $2, $3)", [testSku("invalid"), "invalid", value]),
        (error: { constraint?: string }) => error.constraint === "products_barcode_format_check",
        `barcode ${JSON.stringify(value)} must be rejected by the format constraint`,
      );
      await client.query("rollback to savepoint before_invalid");
    }
  });
});

dbTest("barcode-generate: bulk generation fills only NULL rows and is idempotent", async () => {
  await withTransaction(async (client) => {
    const preExistingNulls = (await client.query("select count(*)::int as n from products where barcode is null")).rows[0].n;

    const toFill: { id: string; sku: string }[] = [];
    for (let index = 0; index < BULK_ROWS; index += 1) {
      const sku = testSku(`bulk-${index}`);
      const { rows } = await client.query("insert into products (sku, name) values ($1, $2) returning id, sku", [sku, "bulk"]);
      toFill.push(rows[0]);
    }

    const preserved: { id: string; barcode: string }[] = [];
    for (let index = 0; index < 2; index += 1) {
      const barcode = `BCTESTKEEP${index}${randomUUID().slice(0, 6).toUpperCase()}`;
      const { rows } = await client.query("insert into products (sku, name, barcode) values ($1, $2, $3) returning id, barcode", [
        testSku(`keep-${index}`),
        "keep",
        barcode,
      ]);
      preserved.push(rows[0]);
    }

    const first = await generateMissingBarcodes(client, { batchSize: 2 });
    assert.equal(first.errors.length, 0, `bulk run reported errors: ${JSON.stringify(first.errors)}`);
    assert.equal(first.moreWork, false);
    assert.equal(first.assigned, preExistingNulls + BULK_ROWS, "every NULL row, including the real catalog, must be filled");

    for (const row of toFill) {
      const { rows } = await client.query("select barcode from products where id = $1", [row.id]);
      assert.equal(isGeneratedBarcode(rows[0].barcode), true, `${row.sku} must have received a generated barcode`);
    }
    for (const row of preserved) {
      const { rows } = await client.query("select barcode from products where id = $1", [row.id]);
      assert.equal(rows[0].barcode, row.barcode, "an existing barcode must be preserved byte-for-byte");
    }

    const second = await generateMissingBarcodes(client);
    assert.equal(second.assigned, 0, "a rerun must allocate nothing");
    assert.equal(second.errors.length, 0);
    for (const row of preserved) {
      const { rows } = await client.query("select barcode from products where id = $1", [row.id]);
      assert.equal(rows[0].barcode, row.barcode, "a rerun must not disturb existing barcodes");
    }
  });
});

dbTest("barcode-generate: bulk generation is recorded in the audit log", async () => {
  await withTransaction(async (client) => {
    const sku = testSku("audit");
    const { rows } = await client.query("insert into products (sku, name) values ($1, $2) returning id", [sku, "audit"]);
    const productId = rows[0].id;

    await generateMissingBarcodes(client, { batchSize: 500 });

    const { rows: logs } = await client.query(
      "select action, new_value, remarks from activity_logs where record_id = $1 and record_type = 'Products'",
      [productId],
    );
    assert.equal(logs.length, 1, "exactly one audit entry per generated barcode");
    assert.equal(logs[0].action, "Generated Barcode");
    assert.equal(logs[0].new_value.barcode.startsWith("OPL"), true);
    assert.equal(logs[0].remarks.includes(sku), true, "the audit entry must name the SKU it belongs to");
  });
});

dbTest("barcode-generate: concurrent bulk runs partition the work", async () => {
  const probe = await pool.connect();
  const available = (await probe.query("select count(*)::int as n from products where barcode is null")).rows[0].n;
  probe.release();

  const clients = await Promise.all(Array.from({ length: 3 }, () => pool.connect()));
  try {
    for (const client of clients) await client.query("begin");
    const results = await Promise.all(clients.map((client) => generateMissingBarcodes(client, { batchSize: 3 })));

    for (const result of results) {
      assert.equal(result.errors.length, 0, `concurrent bulk run reported errors: ${JSON.stringify(result.errors)}`);
    }
    const totalAssigned = results.reduce((sum, result) => sum + result.assigned, 0);
    assert.equal(
      totalAssigned,
      available,
      "across concurrent runs every NULL row is filled exactly once, never twice and never skipped",
    );
  } finally {
    for (const client of clients) {
      await ignoreRollbackFailure(client);
      client.release();
    }
  }
});

dbTest("barcode-generate: the default batch is bounded", () => {
  assert.equal(DEFAULT_BULK_BATCH_SIZE, 250);
  assert.equal(DEFAULT_BULK_BATCH_SIZE <= 1000, true);
});
