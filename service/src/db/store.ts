/**
 * The library's `BlockStore` and `HistoryStore` over Postgres. It follows the
 * library's SQLite store, and passes the same shared tests.
 *
 * Concurrency, in short:
 * - `commit` moves the revision with `update … where revision = $loaded`. Two
 *   commits from one revision: the second waits for the first's row lock, then
 *   finds the revision changed, updates nothing, and returns false. No lock is
 *   held while a calendar is being read, only during the commit itself.
 * - `load` reads the revision and the blocks in one snapshot (repeatable read),
 *   so it never pairs blocks from one commit with the revision of another.
 * - `record` locks the source's row before working out the next state, so two
 *   attempts recorded at once cannot overwrite each other's count.
 */

import type { Pool, PoolClient } from "pg";
import {
  type Attempt,
  type BlockStore,
  type ExternalBlock,
  type HistoryStore,
  nextState,
  type SourceState,
  type StoredBlocks,
  type SyncPlan,
} from "rental-sync";
import { assertSchemaCurrent } from "./migrations.js";
import type { Queryable } from "./queryable.js";

export class PostgresStore implements BlockStore, HistoryStore {
  readonly #pool: Pool;

  private constructor(pool: Pool) {
    this.#pool = pool;
  }

  /** Refuses a database whose migrations are not exactly this release's. */
  static async open(pool: Pool): Promise<PostgresStore> {
    await assertSchemaCurrent(pool);
    return new PostgresStore(pool);
  }

  async load(sourceId: string): Promise<StoredBlocks> {
    return this.#transaction("begin isolation level repeatable read read only", (db) =>
      readBlocks(db, sourceId),
    );
  }

  async commit(plan: SyncPlan, revision: string): Promise<boolean> {
    return this.#transaction("begin", (db) => commitBlocks(db, plan, revision));
  }

  async state(sourceId: string): Promise<SourceState | null> {
    const { rows } = await this.#pool.query<{ state: SourceState | null }>(
      "select state from sync_sources where source_id = $1",
      [sourceId],
    );
    return rows[0]?.state ?? null;
  }

  async record(attempt: Attempt): Promise<void> {
    await this.#transaction("begin", (db) => recordAttempt(db, attempt));
  }

  async recent(sourceId: string, limit: number): Promise<readonly Attempt[]> {
    const { rows } = await this.#pool.query<{ attempt: Attempt }>(
      "select attempt from attempts where source_id = $1 order by id desc limit $2",
      // `limit null` is no limit in Postgres, for Infinity; NaN asks for nothing.
      [sourceId, limit === Number.POSITIVE_INFINITY ? null : Math.max(0, Math.floor(limit) || 0)],
    );
    return rows.map((row) => row.attempt);
  }

  async #transaction<T>(begin: string, work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.#pool.connect();
    let broken = false;
    try {
      await db.query(begin);
      try {
        const result = await work(db);
        await db.query("commit");
        return result;
      } catch (error) {
        // If even the rollback fails, the connection is in an unknown state:
        // close it instead of handing it to the next caller.
        await db.query("rollback").catch(() => {
          broken = true;
        });
        throw error;
      }
    } finally {
      db.release(broken);
    }
  }
}

/** Creates the row the revision lives on. Waits if another transaction is creating it. */
async function addSource(db: Queryable, sourceId: string) {
  await db.query("insert into sync_sources (source_id) values ($1) on conflict do nothing", [
    sourceId,
  ]);
}

/**
 * JSON for a jsonb parameter. node-postgres would send a JavaScript array as a
 * Postgres array, so everything is turned into text here, the same way.
 */
const json = (value: unknown): string | null =>
  value === null || value === undefined ? null : JSON.stringify(value);

/**
 * A source's revision and blocks, on a connection the caller already holds.
 * For one consistent picture, call it inside a repeatable-read transaction or
 * one that has locked the source.
 */
export async function readBlocks(db: Queryable, sourceId: string): Promise<StoredBlocks> {
  const source = await db.query<{ revision: string }>(
    "select revision from sync_sources where source_id = $1",
    [sourceId],
  );
  const { rows } = await db.query<{
    key: string;
    ranges: ExternalBlock["ranges"];
    pending_release: ExternalBlock["pendingRelease"];
    echo: ExternalBlock["echo"];
  }>(
    // `collate "C"`: the same byte order as the SQLite store, whatever the
    // database's own collation is.
    `select key, ranges, pending_release, echo from blocks
     where source_id = $1 order by key collate "C"`,
    [sourceId],
  );
  return {
    revision: source.rows[0]?.revision ?? "0",
    blocks: rows.map((row) => ({
      sourceId,
      key: row.key,
      ranges: row.ranges,
      pendingRelease: row.pending_release,
      echo: row.echo,
    })),
  };
}

/**
 * Saves a plan if the revision is still `revision`, on a connection inside the
 * caller's transaction, so other checks can share it: a worker checks its
 * lease in the same transaction, and nothing is saved if it lost it.
 */
export async function commitBlocks(
  db: Queryable,
  plan: SyncPlan,
  revision: string,
): Promise<boolean> {
  // Revisions come from `load`. Anything else cannot be current.
  if (!/^\d{1,18}$/.test(revision)) return false;
  const { sourceId } = plan;
  await addSource(db, sourceId);
  const moved = await db.query(
    `update sync_sources set revision = revision + 1
     where source_id = $1 and revision = $2::bigint`,
    [sourceId, revision],
  );
  if (moved.rowCount !== 1) return false;
  for (const { key, after } of plan.changes) {
    if (after) {
      await db.query(
        `insert into blocks (source_id, key, ranges, pending_release, echo)
         values ($1, $2, $3, $4, $5)
         on conflict (source_id, key) do update
         set ranges = excluded.ranges, pending_release = excluded.pending_release,
           echo = excluded.echo`,
        [sourceId, key, json(after.ranges), json(after.pendingRelease), json(after.echo)],
      );
    } else {
      await db.query("delete from blocks where source_id = $1 and key = $2", [sourceId, key]);
    }
  }
  return true;
}

/** Keeps an attempt and moves the source's state on, inside the caller's transaction. */
export async function recordAttempt(db: Queryable, attempt: Attempt): Promise<void> {
  const { sourceId } = attempt;
  await addSource(db, sourceId);
  const { rows } = await db.query<{ state: SourceState | null }>(
    "select state from sync_sources where source_id = $1 for update",
    [sourceId],
  );
  const state = nextState(rows[0]?.state ?? null, attempt);
  await db.query("update sync_sources set state = $2 where source_id = $1", [
    sourceId,
    json(state),
  ]);
  await db.query("insert into attempts (source_id, attempt) values ($1, $2)", [
    sourceId,
    json(attempt),
  ]);
}
