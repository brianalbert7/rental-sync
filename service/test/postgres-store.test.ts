import type { ExternalBlock } from "rental-sync";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { PostgresStore } from "../src/db/store.js";
import {
  A,
  attempt,
  B,
  blockStoreContract,
  calendar,
  historyStoreContract,
  planFor,
  stay,
} from "./support/contract.js";
import { freshDatabase } from "./support/db.js";

async function migrated() {
  const database = await freshDatabase();
  await migrate(database.pool);
  return database;
}

const newStore = async () => PostgresStore.open((await migrated()).pool);

// The same cases the library's in-memory and SQLite stores pass.
describe("PostgresStore keeps blocks", () => {
  blockStoreContract(newStore, { it, expect });
});

describe("PostgresStore keeps history", () => {
  historyStoreContract(newStore, { it, expect });
});

describe("PostgresStore", () => {
  it("refuses a database that has not been migrated", async () => {
    const { pool } = await freshDatabase();
    await expect(PostgresStore.open(pool)).rejects.toThrow("Run the migrate command first");
  });

  it("keeps everything for the next process", async () => {
    const { newPool } = await migrated();
    const before = await PostgresStore.open(newPool());
    await before.commit(planFor([], calendar(A, B)), "0");
    await before.record(attempt("2027-06-01T10:00:00.000Z"));
    const after = await PostgresStore.open(newPool());
    expect(await after.load("one")).toEqual(await before.load("one"));
    expect(await after.state("one")).toEqual(await before.state("one"));
    expect(await after.recent("one", 5)).toEqual(await before.recent("one", 5));
  });

  it("saves all of a plan or none of it", async () => {
    const store = await newStore();
    const plan = planFor([], calendar(A, B));
    const [first, second] = plan.changes;
    if (!first || !second?.after) throw new Error("expected two changes");
    // The first change is written; the second cannot be turned into JSON.
    const unsavable = { ...second.after, ranges: [1n] as never };
    const broken = { ...plan, changes: [first, { ...second, after: unsavable }] };
    await expect(store.commit(broken, "0")).rejects.toThrow();
    expect(await store.load("one")).toEqual({ blocks: [], revision: "0" });
    expect(await store.commit(plan, "0")).toBe(true);
  });

  it("treats a revision it never gave out as old", async () => {
    const store = await newStore();
    for (const revision of ["", "-1", "1e3", "abc", "1; drop table blocks", "9".repeat(30)]) {
      expect(await store.commit(planFor([], calendar(A)), revision)).toBe(false);
    }
    expect(await store.load("one")).toEqual({ blocks: [], revision: "0" });
  });

  it("returns blocks in the same order as the SQLite store, whatever the collation", async () => {
    const store = await newStore();
    const keys = ["uid:b", "uid:B", "uid:a", "uid:_", "uid:A"];
    const text = calendar(
      ...keys.map((key, i) => stay(key.slice(4), `2027-06-1${i}`, `2027-06-1${i + 1}`)),
    );
    await store.commit(planFor([], text), "0");
    const loaded = (await store.load("one")).blocks.map((block: ExternalBlock) => block.key);
    expect(loaded).toEqual([...loaded].sort());
  });
});

describe("PostgresStore under concurrency, over separate connections", () => {
  it("lets exactly one of two commits from the same revision win, 100 times in a row", async () => {
    const { newPool } = await migrated();
    const [x, y] = [await PostgresStore.open(newPool(2)), await PostgresStore.open(newPool(2))];
    for (let round = 0; round < 100; round++) {
      const { blocks, revision } = await x.load("one");
      const won = await Promise.all([
        x.commit(planFor(blocks, calendar(A)), revision),
        y.commit(planFor(blocks, calendar(B)), revision),
      ]);
      expect(won.filter(Boolean)).toHaveLength(1);
      expect((await x.load("one")).revision).toBe(String(round + 1));
    }
  });

  it("never pairs blocks from one commit with the revision of another", async () => {
    const { newPool } = await migrated();
    const writer = await PostgresStore.open(newPool(1));
    await writer.commit(planFor([], calendar(A, B)), "0");

    // A pool that, once, makes another commit land exactly between the
    // reader's two queries: after the revision is read, before the blocks are.
    const pool = newPool(1);
    let pause: (() => Promise<void>) | null = async () => {
      const { blocks, revision } = await writer.load("one");
      expect(await writer.commit(planFor(blocks, calendar(A), "one", true), revision)).toBe(true);
    };
    const pausing = new Proxy(pool, {
      get(target, property) {
        if (property !== "connect") return Reflect.get(target, property, target);
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name) {
              const value = Reflect.get(inner, name, inner);
              if (name !== "query") return typeof value === "function" ? value.bind(inner) : value;
              return async (...args: Parameters<typeof inner.query>) => {
                if (pause && String(args[0]).includes("from blocks")) {
                  const run = pause;
                  pause = null;
                  await run();
                }
                return (inner.query as (...a: unknown[]) => unknown)(...args);
              };
            },
          });
        };
      },
    });
    const reader = await PostgresStore.open(pausing);
    const seen = await reader.load("one");

    expect(pause).toBeNull();
    // The snapshot from before the second commit: revision 1 with both blocks.
    // Two separate statements would give revision 1 with one block.
    expect(seen.revision).toBe("1");
    expect(seen.blocks.map((block) => block.key)).toEqual(["uid:a", "uid:b"]);
    expect((await writer.load("one")).revision).toBe("2");
  });

  it("returns every attempt when asked for an unlimited number", async () => {
    const store = await newStore();
    for (let i = 0; i < 3; i++) await store.record(attempt(`2027-06-01T1${i}:00:00.000Z`));
    expect(await store.recent("one", Number.POSITIVE_INFINITY)).toHaveLength(3);
    expect(await store.recent("one", Number.NaN)).toHaveLength(0);
  });

  it("counts every attempt recorded at once: no update is lost", async () => {
    const { newPool } = await migrated();
    const stores = await Promise.all([1, 2, 3, 4].map(() => PostgresStore.open(newPool(5))));
    const failed = (i: number) =>
      attempt(`2027-06-01T10:00:${String(i).padStart(2, "0")}.000Z`, {
        result: "unavailable",
        failure: { code: "timeout", retryable: true },
      });
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => (stores[i % 4] as PostgresStore).record(failed(i))),
    );
    const [store] = stores as [PostgresStore];
    expect((await store.state("one"))?.consecutiveFailures).toBe(40);
    expect(await store.recent("one", 100)).toHaveLength(40);
  });

  it("does not let a commit and an attempt for a new source trip over each other", async () => {
    const { newPool } = await migrated();
    const [x, y] = [await PostgresStore.open(newPool(2)), await PostgresStore.open(newPool(2))];
    for (let i = 0; i < 20; i++) {
      const source = `new-${i}`;
      const [won] = await Promise.all([
        x.commit(planFor([], calendar(A), source), "0"),
        y.record(attempt("2027-06-01T10:00:00.000Z", { sourceId: source })),
      ]);
      expect(won).toBe(true);
    }
  });
});
