import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertSchemaCurrent,
  MIGRATIONS_DIR,
  type Migration,
  MigrationError,
  migrate,
  readMigrations,
} from "../src/db/migrations.js";
import { freshDatabase } from "./support/db.js";

const tables = async (pool: Awaited<ReturnType<typeof freshDatabase>>["pool"]) =>
  (
    await pool.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_schema = 'public' order by 1",
    )
  ).rows.map((row) => row.name);

describe("the migration files", () => {
  it("match migrations.lock: a committed migration is never edited", () => {
    const lock = readFileSync(join(MIGRATIONS_DIR, "migrations.lock"), "utf8")
      .split("\n")
      .filter((line) => line && !line.startsWith("#"));
    expect(readMigrations().map((m) => `${m.name} ${m.checksum}`)).toEqual(lock);
  });

  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each([
    [["0001_a.sql", "0003_c.sql"], "without gaps"],
    [["0001_a.sql", "0001_b.sql"], "without gaps"],
    [["1_a.sql"], "not understood"],
    [["0001_A.sql"], "not understood"],
  ])("refuses the files %j", (names, message) => {
    const folder = mkdtempSync(join(dir, "case-"));
    for (const name of names) writeFileSync(join(folder, name), "select 1;");
    expect(() => readMigrations(folder)).toThrow(message);
  });
});

describe("migrate", () => {
  it("applies every migration once, and then nothing", async () => {
    const { pool } = await freshDatabase();
    await expect(assertSchemaCurrent(pool)).rejects.toThrow("needs 5 more migration");
    expect(await migrate(pool)).toEqual([
      "0001_initial.sql",
      "0002_api.sql",
      "0003_jobs.sql",
      "0004_observability.sql",
      "0005_outbound.sql",
    ]);
    expect(await migrate(pool)).toEqual([]);
    await assertSchemaCurrent(pool);
    expect(await tables(pool)).toEqual([
      "attempts",
      "blocks",
      "idempotency_keys",
      "outbound_calendars",
      "schema_migrations",
      "sources",
      "sync_requests",
      "sync_sources",
      "workers",
    ]);
  });

  it("lets three processes migrate at once: each migration runs exactly once", async () => {
    const { newPool } = await freshDatabase();
    const results = await Promise.all([newPool(1), newPool(1), newPool(1)].map((p) => migrate(p)));
    expect(results.flat().sort()).toEqual([
      "0001_initial.sql",
      "0002_api.sql",
      "0003_jobs.sql",
      "0004_observability.sql",
      "0005_outbound.sql",
    ]);
    const pool = newPool(1);
    expect((await pool.query("select count(*)::int as n from schema_migrations")).rows[0].n).toBe(
      5,
    );
  });

  it("waits for another runner longer than the usual query time limit", async () => {
    const { newPool } = await freshDatabase();
    const holder = newPool(1);
    const client = await holder.connect();
    await client.query("select pg_advisory_lock(7143202601)");
    // A pool whose queries are cancelled after 300 ms, as a strict default could be.
    const waiting = migrate(newPool(1, 300));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await client.query("select pg_advisory_unlock(7143202601)");
    client.release();
    expect(await waiting).toEqual([
      "0001_initial.sql",
      "0002_api.sql",
      "0003_jobs.sql",
      "0004_observability.sql",
      "0005_outbound.sql",
    ]);
    // The limit is back on the connection afterwards.
    const pool = newPool(1, 300);
    await migrate(pool);
    const { rows } = await pool.query("show statement_timeout");
    expect(rows[0].statement_timeout).toBe("300ms");
  });

  it("refuses a database where an applied migration was edited since, and changes nothing", async () => {
    const { pool } = await freshDatabase();
    await migrate(pool);
    const edited = readMigrations().map((m) => ({ ...m, checksum: `${m.checksum.slice(1)}0` }));
    await expect(migrate(pool, edited)).rejects.toThrow("was changed after it was applied");
    await expect(assertSchemaCurrent(pool, edited)).rejects.toThrow(MigrationError);
  });

  it("refuses a database from a newer release, and leaves it alone", async () => {
    const { pool } = await freshDatabase();
    await migrate(pool);
    await pool.query(
      "insert into schema_migrations (version, name, checksum) values (6, '0006_future.sql', 'x')",
    );
    const before = await tables(pool);
    await expect(migrate(pool)).rejects.toThrow("does not know");
    await expect(assertSchemaCurrent(pool)).rejects.toThrow("does not know");
    expect(await tables(pool)).toEqual(before);
  });

  it("undoes the whole of a migration that fails, and records nothing for it", async () => {
    const { pool } = await freshDatabase();
    const sql = "create table half_done (id int); select 1 / 0;";
    const broken: Migration = {
      version: 6,
      name: "0006_broken.sql",
      sql,
      checksum: createHash("sha256").update(sql).digest("hex"),
    };
    await expect(migrate(pool, [...readMigrations(), broken])).rejects.toThrow("division by zero");
    expect(await tables(pool)).not.toContain("half_done");
    const { rows } = await pool.query("select version from schema_migrations order by version");
    expect(rows).toEqual([
      { version: 1 },
      { version: 2 },
      { version: 3 },
      { version: 4 },
      { version: 5 },
    ]);
    // The lock was given back: another run can go on.
    expect(await migrate(pool)).toEqual([]);
  });
});
