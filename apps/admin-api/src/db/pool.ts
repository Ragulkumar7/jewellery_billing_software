import { Pool } from "pg";
import { env } from "../config/index.js";
import { logger } from "@repo/utils/logger";

export const pool = env.DATABASE_URL
  ? new Pool({
      connectionString: env.DATABASE_URL,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    })
  : null;

// Without an 'error' listener pg crashes the process on idle-client errors
// (e.g. the database restarting under the pool). Log and let the pool recover.
if (pool) {
  pool.on("error", (error) => {
    logger.error({ err: error }, "PostgreSQL pool error");
  });
}

export async function databaseReady(): Promise<boolean> {
  if (!pool) return false;
  const client = await pool.connect();
  try {
    await client.query("select 1");
    return true;
  } finally {
    client.release();
  }
}
