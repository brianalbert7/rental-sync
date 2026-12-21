/**
 * Versioned SQL migrations: numbered files in `migrations/`, applied in order,
 * each in its own transaction, and recorded with their SHA-256.
 *
 * A database is refused, and left alone, if a migration it has applied was
 * edited since, or if it has one this release does not know: a newer release
 * has used it, and guessing could lose blocks. A lost block opens a night.
 *
 * Each file runs inside a transaction, so it must not hold its own `begin` or
 * `commit`, nor statements that cannot run in one, such as
 * `create index concurrently`. Those would need a runner of their own.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

export class MigrationError extends Error {
  override readonly name = "MigrationError";
}

/** `migrations/` next to `src/` and `dist/`, so the same path works built or not. */
export const MIGRATIONS_DIR = fileURLToPath(new URL("../../migrations/", import.meta.url));

const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;

/** Every migration file, in order. Refuses gaps and repeated numbers. */
export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const migrations = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .map((file): Migration => {
      const match = FILE.exec(file);
      if (!match) throw new MigrationError(`Migration file name not understood: ${file}`);
      const sql = readFileSync(`${dir}/${file}`, "utf8");
      return {
        version: Number(match[1]),
        name: file,
        sql,
        checksum: createHash("sha256").update(sql).digest("hex"),
      };
    })
    .sort((a, b) => a.version - b.version);
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new MigrationError(
        `Migrations must be numbered 1, 2, 3… without gaps: ${migration.name}`,
      );
    }
  });
  return migrations;
}

// Any fixed number. Session-level, so it holds across the transactions below.
const LOCK = 7_143_202_601;

interface Applied {
  readonly version: number;
  readonly checksum: string;
}

/** Brings the database up to date. Returns the names of the migrations it applied. */
export async function migrate(
  pool: Pool,
  migrations: readonly Migration[] = readMigrations(),
): Promise<string[]> {
  const client = await pool.connect();
  let broken = false;
  try {
    // Waiting for another runner, or building an index, can take longer than
    // the pool's usual limit. Undone below, before the connection goes back.
    await client.query("set statement_timeout = 0");
    // Two processes migrating at once wait for each other instead of racing.
    await client.query("select pg_advisory_lock($1)", [LOCK]);
    try {
      await client.query(`
        create table if not exists schema_migrations (
          version integer primary key,
          name text not null,
          checksum text not null,
          applied_at timestamptz not null default now()
        )`);
      const applied = await appliedIn(client);
      check(applied, migrations, "migrate");
      const done: string[] = [];
      for (const migration of migrations.slice(applied.length)) {
        await client.query("begin");
        try {
          await client.query(migration.sql);
          await client.query(
            "insert into schema_migrations (version, name, checksum) values ($1, $2, $3)",
            [migration.version, migration.name, migration.checksum],
          );
          await client.query("commit");
        } catch (error) {
          // The migration's own error is the useful one, not the rollback's.
          await client.query("rollback").catch(() => {
            broken = true;
          });
          throw error;
        }
        done.push(migration.name);
      }
      return done;
    } finally {
      // If this fails, the connection may still hold the lock: it is closed
      // below rather than returned to the pool.
      await client.query("select pg_advisory_unlock($1)", [LOCK]).catch(() => {
        broken = true;
      });
      await client.query("reset statement_timeout").catch(() => {
        broken = true;
      });
    }
  } finally {
    client.release(broken);
  }
}

/** Throws unless every migration, and nothing else, has been applied. Changes nothing. */
export async function assertSchemaCurrent(
  pool: Pool,
  migrations: readonly Migration[] = readMigrations(),
) {
  const client = await pool.connect();
  try {
    const exists = await client.query("select to_regclass('schema_migrations') as name");
    const applied = exists.rows[0]?.name === null ? [] : await appliedIn(client);
    check(applied, migrations, "use");
    if (applied.length < migrations.length) {
      throw new MigrationError(
        `The database needs ${migrations.length - applied.length} more migration(s). Run the migrate command first.`,
      );
    }
  } finally {
    client.release();
  }
}

async function appliedIn(client: PoolClient): Promise<Applied[]> {
  const { rows } = await client.query<Applied>(
    "select version, checksum from schema_migrations order by version",
  );
  return rows;
}

function check(applied: readonly Applied[], migrations: readonly Migration[], action: string) {
  applied.forEach((row, index) => {
    const known = migrations[index];
    if (!known || row.version !== known.version) {
      throw new MigrationError(
        `The database has migration ${row.version}, which this release does not know. Refusing to ${action} it.`,
      );
    }
    if (row.checksum !== known.checksum) {
      throw new MigrationError(
        `Migration ${known.name} was changed after it was applied. Refusing to ${action} the database.`,
      );
    }
  });
}
