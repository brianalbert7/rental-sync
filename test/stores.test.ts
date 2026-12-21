import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Attempt,
  type BlockStore,
  type HistoryStore,
  MemoryBlockStore,
  MemoryHistoryStore,
  nextState,
  type SourceState,
} from "../src/index.js";
import { SqliteStore } from "../src/node/sqlite.js";
import { calendar } from "./helpers.js";
import {
  A,
  attempt,
  B,
  blockStoreContract,
  historyStoreContract,
  planFor,
} from "./store-contract.js";

const dir = mkdtempSync(join(tmpdir(), "rental-sync-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `${files++}.db`);

describe.each<[string, () => BlockStore]>([
  ["MemoryBlockStore", () => new MemoryBlockStore()],
  ["SqliteStore", () => new SqliteStore(newFile())],
])("%s keeps blocks", (_name, create) => {
  blockStoreContract(create, { it, expect });
});

describe.each<[string, () => HistoryStore]>([
  ["MemoryHistoryStore", () => new MemoryHistoryStore()],
  ["SqliteStore", () => new SqliteStore(newFile())],
])("%s keeps history", (_name, create) => {
  historyStoreContract(create, { it, expect });
});

it("one stretch of trouble has one beginning, whatever goes wrong in it", () => {
  const results = ["complete", "rejected", "incomplete", "superseded", "unavailable", "complete"];
  let state: SourceState | null = null;
  const since: (string | null)[] = [];
  results.forEach((result, hour) => {
    const at = `2027-06-01T1${hour}:00:00.000Z`;
    state = nextState(state, attempt(at, { result: result as Attempt["result"] }));
    since.push(state.incompleteSince);
  });
  const began = "2027-06-01T11:00:00.000Z";
  expect(since).toEqual([null, began, began, began, began, null]);
});

it("losing to another sync does not begin a stretch of trouble", () => {
  const lost = nextState(null, attempt("2027-06-01T10:00:00.000Z", { result: "superseded" }));
  expect(lost.incompleteSince).toBeNull();
});

it("state from before trouble was dated does not start its clock again", () => {
  const { incompleteSince: _, ...old } = nextState(
    null,
    attempt("2027-06-01T10:00:00.000Z", { result: "incomplete" }),
  );
  const failed = attempt("2027-06-01T15:00:00.000Z", { result: "unavailable" });
  expect(nextState(old as SourceState, failed).incompleteSince).toBe(old.lastReadAt);
});

it("losing to another sync neither counts as a failure nor clears one", () => {
  const failed = nextState(null, attempt("2027-06-01T10:00:00.000Z", { result: "rejected" }));
  const lost = nextState(failed, attempt("2027-06-01T11:00:00.000Z", { result: "superseded" }));
  expect(lost).toMatchObject({ consecutiveFailures: 1, lastReadAt: null });
});

describe("SqliteStore", () => {
  it("survives a restart", async () => {
    const file = newFile();
    const before = new SqliteStore(file);
    await before.commit(planFor([], calendar(A)), "0");
    await before.record(attempt("2027-06-01T10:00:00.000Z"));
    const [blocks, state] = [await before.load("one"), await before.state("one")];
    before.close();
    const after = new SqliteStore(file);
    expect(await after.load("one")).toEqual(blocks);
    expect(await after.state("one")).toEqual(state);
    after.close();
  });

  it("refuses a file from a release with other tables, and leaves it alone", async () => {
    const file = newFile();
    const store = new SqliteStore(file);
    await store.commit(planFor([], calendar(A)), "0");
    store.close();
    const db = new DatabaseSync(file);
    db.exec("update rental_sync_schema set version = 2");
    expect(() => new SqliteStore(file)).toThrow("schema version 2");
    expect(db.prepare("select count(*) as n from rental_sync_blocks").get()?.n).toBe(1);
    db.exec("update rental_sync_schema set version = 1");
    db.close();
    expect((await new SqliteStore(file).load("one")).blocks).toHaveLength(1);
  });

  it("checks the revision across connections to one file", async () => {
    const file = newFile();
    const [x, y] = [new SqliteStore(file), new SqliteStore(file)];
    const { revision } = await x.load("one");
    expect(await y.commit(planFor([], calendar(B)), revision)).toBe(true);
    expect(await x.commit(planFor([], calendar(A)), revision)).toBe(false);
    expect((await x.load("one")).blocks.map((block) => block.key)).toEqual(["uid:b"]);
  });

  it("saves all of a plan or none of it", async () => {
    const store = new SqliteStore(newFile());
    const plan = planFor([], calendar(A, B));
    const [first, second] = plan.changes;
    if (!first || !second?.after) throw new Error("expected two changes");
    // The first change can be written; the second cannot be turned into JSON.
    const unsavable = { ...second.after, ranges: [1n] as never };
    const broken = { ...plan, changes: [first, { ...second, after: unsavable }] };
    await expect(store.commit(broken, "0")).rejects.toThrow();
    expect(await store.load("one")).toEqual({ blocks: [], revision: "0" });
    expect(await store.commit(plan, "0")).toBe(true);
  });
});
