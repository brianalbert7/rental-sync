import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Attempt,
  type BlockStore,
  type ExternalBlock,
  type HistoryStore,
  MemoryBlockStore,
  MemoryHistoryStore,
  nextState,
  planSync,
  readFeed,
  type SourceState,
  type SyncPlan,
  toCalendarDate,
} from "../src/index.js";
import { SqliteStore } from "../src/node/sqlite.js";
import { calendar, NEW_YORK, stay } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "rental-sync-db-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;
const newFile = () => join(dir, `${files++}.db`);

const A = stay("a", "2027-06-10", "2027-06-15");
const B = stay("b", "2027-07-01", "2027-07-05");

function planFor(
  stored: readonly ExternalBlock[],
  text: string,
  sourceId = "one",
  approve = false,
): SyncPlan {
  return planSync({
    sourceId,
    stored,
    reading: readFeed(text, NEW_YORK),
    now: new Date("2027-06-01T12:00:00Z"),
    today: toCalendarDate("2027-06-01"),
    approveRelease: () => approve,
  });
}

function attempt(finishedAt: string, more: Partial<Attempt> = {}): Attempt {
  return {
    sourceId: "one",
    startedAt: finishedAt,
    finishedAt,
    result: "complete",
    failure: null,
    issues: [],
    changes: 0,
    awaitingApproval: 0,
    nextAttemptAt: "2027-06-02T00:00:00.000Z",
    ...more,
  };
}

describe.each<[string, () => BlockStore]>([
  ["MemoryBlockStore", () => new MemoryBlockStore()],
  ["SqliteStore", () => new SqliteStore(newFile())],
])("%s keeps blocks", (_name, create) => {
  it("starts empty, and returns what was saved", async () => {
    const store = create();
    const empty = await store.load("one");
    expect(empty.blocks).toEqual([]);
    const plan = planFor([], calendar(A, B));
    expect(await store.commit(plan, empty.revision)).toBe(true);
    const saved = await store.load("one");
    expect(saved.blocks).toEqual(plan.changes.map((change) => change.after));
    expect(saved.revision).not.toBe(empty.revision);
  });

  it("updates and removes, waiting releases included", async () => {
    const store = create();
    const save = async (text: string, approve: boolean) => {
      const { blocks, revision } = await store.load("one");
      await store.commit(planFor(blocks, text, "one", approve), revision);
      return (await store.load("one")).blocks;
    };
    await save(calendar(A, B), false);
    expect((await save(calendar(B), false))[0]?.pendingRelease?.reason).toBe("missing");
    expect((await save(calendar(A, B), false))[0]?.pendingRelease).toBeNull();
    expect((await save(calendar(B), true)).map((block) => block.key)).toEqual(["uid:b"]);
  });

  it("keeps the mark on a suspected copy", async () => {
    const store = create();
    const reading = readFeed(calendar(A), NEW_YORK);
    if (reading.status === "rejected") throw new Error("rejected");
    const plan = planSync({
      sourceId: "one",
      stored: [],
      reading,
      now: new Date("2027-06-01T12:00:00Z"),
      today: toCalendarDate("2027-06-01"),
      echoes: { sent: reading.claims.flatMap((claim) => claim.ranges) },
    });
    await store.commit(plan, (await store.load("one")).revision);
    expect((await store.load("one")).blocks).toMatchObject([{ echo: { unsentSince: null } }]);
  });

  it("refuses an old revision and changes nothing", async () => {
    const store = create();
    const { revision } = await store.load("one");
    await store.commit(planFor([], calendar(A)), revision);
    const saved = await store.load("one");
    expect(await store.commit(planFor([], calendar(B)), revision)).toBe(false);
    expect(await store.load("one")).toEqual(saved);
  });

  it("lets only one of two syncs that started together win", async () => {
    const store = create();
    const { revision } = await store.load("one");
    const won = await Promise.all([
      store.commit(planFor([], calendar(A)), revision),
      store.commit(planFor([], calendar(B)), revision),
    ]);
    expect(won.sort()).toEqual([false, true]);
    expect((await store.load("one")).blocks).toHaveLength(1);
  });

  it("keeps sources apart", async () => {
    const store = create();
    const { revision } = await store.load("one");
    await store.commit(planFor([], calendar(A), "one"), revision);
    await store.commit(planFor([], calendar(A), "two"), (await store.load("two")).revision);
    const one = await store.load("one");
    const { blocks, revision: second } = await store.load("two");
    await store.commit(planFor(blocks, calendar(), "two", true), second);
    expect((await store.load("two")).blocks).toEqual([]);
    expect(await store.load("one")).toEqual(one);
  });
});

describe.each<[string, () => HistoryStore]>([
  ["MemoryHistoryStore", () => new MemoryHistoryStore()],
  ["SqliteStore", () => new SqliteStore(newFile())],
])("%s keeps history", (_name, create) => {
  it("updates the state and returns the newest attempts first", async () => {
    const store = create();
    expect(await store.state("one")).toBeNull();
    const first = attempt("2027-06-01T10:00:00.000Z");
    const second = attempt("2027-06-01T11:00:00.000Z", {
      result: "unavailable",
      failure: { code: "http-status", retryable: true, httpStatus: 503 },
    });
    await store.record(first);
    await store.record(second);
    await store.record(attempt("2027-06-01T12:00:00.000Z", { sourceId: "two" }));
    expect(await store.recent("one", 10)).toEqual([second, first]);
    expect(await store.recent("one", 1)).toEqual([second]);
    expect(await store.state("one")).toEqual({
      lastAttemptAt: second.finishedAt,
      lastReadAt: first.finishedAt,
      lastCompleteAt: first.finishedAt,
      incompleteSince: second.finishedAt,
      consecutiveFailures: 1,
      nextAttemptAt: second.nextAttemptAt,
    });
  });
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
