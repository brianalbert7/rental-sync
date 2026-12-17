/**
 * Entry point `rental-sync/sqlite`. Keeps blocks and history in one SQLite file.
 *
 * Also the example to follow when writing a store for another database: the
 * revision check and the changes are one transaction, so two syncs of a source
 * can never both succeed from the same starting point.
 */

import { DatabaseSync } from "node:sqlite";
import { type Attempt, type HistoryStore, nextState, type SourceState } from "../history.js";
import type { ExternalBlock, SyncPlan } from "../plan.js";
import type { BlockStore, StoredBlocks } from "../store.js";

/**
 * Raise this when the tables change, and add the step that brings an older file
 * up to date. It has its own table because the file may belong to the host,
 * which may use SQLite's `user_version` itself.
 */
const SCHEMA_VERSION = 1;

const SCHEMA = `
  create table if not exists rental_sync_sources (
    source_id text primary key,
    revision integer not null default 0,
    state text
  ) strict;
  create table if not exists rental_sync_blocks (
    source_id text not null references rental_sync_sources (source_id),
    key text not null,
    ranges text not null,
    pending_release text,
    echo text,
    primary key (source_id, key)
  ) strict;
  create table if not exists rental_sync_attempts (
    id integer primary key,
    source_id text not null references rental_sync_sources (source_id),
    attempt text not null
  ) strict;
  create index if not exists rental_sync_attempts_by_source
    on rental_sync_attempts (source_id, id);
`;

export class SqliteStore implements BlockStore, HistoryStore {
  readonly #db: DatabaseSync;

  /** Opens the file, creating it if needed. */
  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    // Wait for another process instead of failing at once.
    this.#db.exec("pragma busy_timeout = 5000; pragma foreign_keys = on;");
    try {
      this.#transaction(() => this.#prepare());
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #prepare(): void {
    this.#db.exec(
      "create table if not exists rental_sync_schema (version integer not null) strict;",
    );
    const found = this.#db.prepare("select version from rental_sync_schema").get()?.version;
    if (found === undefined) {
      this.#db.prepare("insert into rental_sync_schema (version) values (?)").run(SCHEMA_VERSION);
    } else if (found !== SCHEMA_VERSION) {
      // Guessing could lose blocks, and a lost block opens a night.
      throw new Error(
        `This database has Rental Sync schema version ${found}, but this release needs ${SCHEMA_VERSION}`,
      );
    }
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  async load(sourceId: string): Promise<StoredBlocks> {
    // One transaction, so the blocks and the revision belong together.
    return this.#transaction(() => ({
      revision: String(this.#source(sourceId)?.revision ?? 0),
      blocks: this.#db
        .prepare(
          "select key, ranges, pending_release, echo from rental_sync_blocks where source_id = ? order by key",
        )
        .all(sourceId)
        .map(
          (row): ExternalBlock => ({
            sourceId,
            key: String(row.key),
            ranges: JSON.parse(String(row.ranges)),
            pendingRelease:
              row.pending_release === null ? null : JSON.parse(String(row.pending_release)),
            echo: row.echo === null ? null : JSON.parse(String(row.echo)),
          }),
        ),
    }));
  }

  async commit(plan: SyncPlan, revision: string): Promise<boolean> {
    const { sourceId } = plan;
    return this.#transaction(() => {
      this.#addSource(sourceId);
      const moved = this.#db
        .prepare(
          "update rental_sync_sources set revision = revision + 1 where source_id = ? and revision = ?",
        )
        .run(sourceId, Number(revision));
      if (Number(moved.changes) === 0) return false;

      const save = this.#db.prepare(
        `insert into rental_sync_blocks (source_id, key, ranges, pending_release, echo)
         values (?, ?, ?, ?, ?)
         on conflict (source_id, key) do update
         set ranges = excluded.ranges, pending_release = excluded.pending_release,
           echo = excluded.echo`,
      );
      const remove = this.#db.prepare(
        "delete from rental_sync_blocks where source_id = ? and key = ?",
      );
      for (const { key, after } of plan.changes) {
        if (after) {
          const pending = after.pendingRelease && JSON.stringify(after.pendingRelease);
          const echo = after.echo && JSON.stringify(after.echo);
          save.run(sourceId, key, JSON.stringify(after.ranges), pending, echo);
        } else {
          remove.run(sourceId, key);
        }
      }
      return true;
    });
  }

  async state(sourceId: string): Promise<SourceState | null> {
    return this.#state(sourceId);
  }

  async record(attempt: Attempt): Promise<void> {
    const { sourceId } = attempt;
    this.#transaction(() => {
      this.#addSource(sourceId);
      const state = nextState(this.#state(sourceId), attempt);
      this.#db
        .prepare("update rental_sync_sources set state = ? where source_id = ?")
        .run(JSON.stringify(state), sourceId);
      this.#db
        .prepare("insert into rental_sync_attempts (source_id, attempt) values (?, ?)")
        .run(sourceId, JSON.stringify(attempt));
    });
  }

  async recent(sourceId: string, limit: number): Promise<readonly Attempt[]> {
    return this.#db
      .prepare(
        "select attempt from rental_sync_attempts where source_id = ? order by id desc limit ?",
      )
      .all(sourceId, limit)
      .map((row) => JSON.parse(String(row.attempt)));
  }

  #source(sourceId: string) {
    return this.#db
      .prepare("select revision, state from rental_sync_sources where source_id = ?")
      .get(sourceId);
  }

  #state(sourceId: string): SourceState | null {
    const state = this.#source(sourceId)?.state;
    return typeof state === "string" ? JSON.parse(state) : null;
  }

  #addSource(sourceId: string): void {
    this.#db
      .prepare("insert into rental_sync_sources (source_id) values (?) on conflict do nothing")
      .run(sourceId);
  }

  #transaction<T>(work: () => T): T {
    // "immediate" takes the write lock now, so nothing changes between a check and its write.
    this.#db.exec("begin immediate");
    try {
      const result = work();
      this.#db.exec("commit");
      return result;
    } catch (error) {
      this.#db.exec("rollback");
      throw error;
    }
  }
}
