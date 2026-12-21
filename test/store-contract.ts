/**
 * The cases every store must pass. The library runs them against its own
 * stores; the service in service/ runs them against Postgres. They take the
 * test functions as arguments so that each runner uses its own copy of Vitest.
 */

import type { ExpectStatic, TestAPI } from "vitest";
import {
  type Attempt,
  type BlockStore,
  type ExternalBlock,
  type HistoryStore,
  planSync,
  readFeed,
  type SyncPlan,
  toCalendarDate,
} from "../src/index.js";
import { calendar, NEW_YORK, stay } from "./helpers.js";

export interface Runner {
  readonly it: TestAPI;
  readonly expect: ExpectStatic;
}

type Create<T> = () => T | Promise<T>;

export const A = stay("a", "2027-06-10", "2027-06-15");
export const B = stay("b", "2027-07-01", "2027-07-05");

export function planFor(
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

export function attempt(finishedAt: string, more: Partial<Attempt> = {}): Attempt {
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

export function blockStoreContract(create: Create<BlockStore>, { it, expect }: Runner) {
  it("starts empty, and returns what was saved", async () => {
    const store = await create();
    const empty = await store.load("one");
    expect(empty.blocks).toEqual([]);
    const plan = planFor([], calendar(A, B));
    expect(await store.commit(plan, empty.revision)).toBe(true);
    const saved = await store.load("one");
    expect(saved.blocks).toEqual(plan.changes.map((change) => change.after));
    expect(saved.revision).not.toBe(empty.revision);
  });

  it("updates and removes, waiting releases included", async () => {
    const store = await create();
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
    const store = await create();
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
    const store = await create();
    const { revision } = await store.load("one");
    await store.commit(planFor([], calendar(A)), revision);
    const saved = await store.load("one");
    expect(await store.commit(planFor([], calendar(B)), revision)).toBe(false);
    expect(await store.load("one")).toEqual(saved);
  });

  it("lets only one of two syncs that started together win", async () => {
    const store = await create();
    const { revision } = await store.load("one");
    const won = await Promise.all([
      store.commit(planFor([], calendar(A)), revision),
      store.commit(planFor([], calendar(B)), revision),
    ]);
    expect(won.sort()).toEqual([false, true]);
    expect((await store.load("one")).blocks).toHaveLength(1);
  });

  it("keeps sources apart", async () => {
    const store = await create();
    const { revision } = await store.load("one");
    await store.commit(planFor([], calendar(A), "one"), revision);
    await store.commit(planFor([], calendar(A), "two"), (await store.load("two")).revision);
    const one = await store.load("one");
    const { blocks, revision: second } = await store.load("two");
    await store.commit(planFor(blocks, calendar(), "two", true), second);
    expect((await store.load("two")).blocks).toEqual([]);
    expect(await store.load("one")).toEqual(one);
  });
}

export function historyStoreContract(create: Create<HistoryStore>, { it, expect }: Runner) {
  it("updates the state and returns the newest attempts first", async () => {
    const store = await create();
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
}
