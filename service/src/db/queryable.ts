import type { Pool, PoolClient } from "pg";

/** A pool, or a connection inside a transaction: both can run a query. */
export type Queryable = Pick<Pool | PoolClient, "query">;

/** Runs `work` in one transaction on one connection, and always gives the connection back. */
export async function inTransaction<T>(
  pool: Pool,
  work: (db: PoolClient) => Promise<T>,
  begin = "begin",
): Promise<T> {
  const db = await pool.connect();
  let broken = false;
  try {
    await db.query(begin);
    try {
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback").catch(() => {
        broken = true;
      });
      throw error;
    }
  } finally {
    db.release(broken);
  }
}
