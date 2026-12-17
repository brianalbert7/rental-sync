import { describe, expect, it } from "vitest";
import {
  approveReleases,
  type BlockStore,
  dateRange,
  MemoryBlockStore,
  type SyncRequest,
  syncSource,
} from "../src/index.js";
import { calendar, fixture, short, stay } from "./helpers.js";

const A = stay("a", "2027-06-10", "2027-06-15");
const B = stay("b", "2027-07-01", "2027-07-05");

function setup() {
  const store = new MemoryBlockStore();
  const sync = (text: string | Error, more: Partial<SyncRequest> = {}) =>
    syncSource({
      sourceId: "source-1",
      propertyTimeZone: "America/New_York",
      store,
      input: {
        read: async () => {
          if (text instanceof Error) throw text;
          return text;
        },
      },
      now: () => new Date("2027-06-01T12:00:00Z"),
      ...more,
    });
  return { store, sync };
}

describe("syncSource", () => {
  it("saves, then has nothing to do", async () => {
    const { store, sync } = setup();
    expect((await sync(fixture("all-day-feed.ics"))).status).toBe("saved");
    const { blocks } = await store.load("source-1");
    expect(blocks).toHaveLength(2);
    expect((await sync(fixture("all-day-feed.ics"))).status).toBe("unchanged");
    expect((await store.load("source-1")).blocks).toEqual(blocks);
  });

  it("changes nothing when the calendar cannot be obtained, and does not repeat the error", async () => {
    const { store, sync } = setup();
    await sync(calendar(A));
    const saved = await store.load("source-1");
    const outcome = await sync(new Error("GET https://feeds.example/secret-token.ics failed"), {
      approveRelease: () => true,
    });
    expect(outcome).toEqual({
      status: "unavailable",
      failure: { code: "unknown", retryable: true },
    });
    expect(await store.load("source-1")).toEqual(saved);
  });

  it("changes nothing when the calendar is rejected, and says why", async () => {
    const { store, sync } = setup();
    await sync(calendar(A));
    const saved = await store.load("source-1");
    expect(await sync(fixture("cut-short.ics"), { approveRelease: () => true })).toMatchObject({
      status: "rejected",
      issues: [{ code: "malformed" }],
    });
    expect(await store.load("source-1")).toEqual(saved);
  });

  it("previews a release, then applies it once approved", async () => {
    const { store, sync } = setup();
    await sync(calendar(A, B));
    const preview = await sync(calendar(B));
    if (preview.status !== "saved") throw new Error(preview.status);
    const ids = preview.plan.awaitingApproval.map((proposal) => proposal.id);
    expect((await store.load("source-1")).blocks).toHaveLength(2);
    await sync(calendar(B), { approveRelease: approveReleases(ids) });
    expect((await store.load("source-1")).blocks.map((block) => block.key)).toEqual(["uid:b"]);
  });

  it("does not let an approval outlive the release it was for", async () => {
    const { store, sync } = setup();
    const at = (hour: string) => ({ now: () => new Date(`2027-06-01T${hour}:00:00Z`) });
    await sync(calendar(A, B), at("12"));
    const reviewed = await sync(calendar(B), at("13"));
    if (reviewed.status !== "saved") throw new Error(reviewed.status);
    const approveRelease = approveReleases(reviewed.plan.awaitingApproval.map(({ id }) => id));
    await sync(calendar(A, B), at("14"));
    await sync(calendar(B), { ...at("15"), approveRelease });
    expect((await store.load("source-1")).blocks).toHaveLength(2);
  });

  it("does not let a slow read of an old file win over a newer sync", async () => {
    const { store, sync } = setup();
    const outcome = await sync("", {
      input: {
        read: async () => {
          await sync(calendar(B));
          return calendar(A);
        },
      },
    });
    expect(outcome).toEqual({ status: "superseded" });
    expect((await store.load("source-1")).blocks.map((block) => block.key)).toEqual(["uid:b"]);
  });

  it("does not call itself up to date when a newer sync saved meanwhile", async () => {
    const { store, sync } = setup();
    await sync(calendar(A));
    const outcome = await sync("", {
      input: {
        read: async () => {
          await sync(calendar(A, B));
          return calendar(A);
        },
      },
    });
    expect(outcome).toEqual({ status: "superseded" });
    expect((await store.load("source-1")).blocks).toHaveLength(2);
  });

  it("shows a preview without saving it", async () => {
    const { store, sync } = setup();
    const outcome = await sync(calendar(A), { preview: true });
    expect(outcome).toMatchObject({ status: "preview", plan: { changes: [{ kind: "add" }] } });
    expect((await store.load("source-1")).blocks).toEqual([]);
    await sync(calendar(A));
    const saved = await store.load("source-1");
    expect((await sync(calendar(A), { preview: true })).status).toBe("unchanged");
    expect(await store.load("source-1")).toEqual(saved);
  });

  it("asks what was sent only after reading the feed", async () => {
    const { store, sync } = setup();
    const order: string[] = [];
    await sync("", {
      input: {
        read: async () => {
          order.push("read");
          return calendar(A);
        },
      },
      echoes: {
        sent: async () => {
          order.push("sent");
          return [dateRange("2027-06-01", "2027-06-30")];
        },
      },
    });
    expect(order).toEqual(["read", "sent"]);
    expect((await store.load("source-1")).blocks[0]?.echo).toEqual({ unsentSince: null });
  });

  it("decides what today is at the property", async () => {
    // 03:00 UTC on the 15th: the last night of stay A is still under way in New York.
    const now = () => new Date("2027-06-15T03:00:00Z");
    const { sync } = setup();
    await sync(calendar(A, B));
    const outcome = await sync(calendar(B), { now });
    if (outcome.status !== "saved") throw new Error(outcome.status);
    expect(short(outcome.plan.awaitingApproval[0]?.ranges ?? [])).toEqual([
      "2027-06-14/2027-06-15",
    ]);
  });

  it("keeps sources apart in one store", async () => {
    const { store, sync } = setup();
    await sync(calendar(A));
    await sync(calendar(A), { sourceId: "source-2" });
    await sync(calendar(), { approveRelease: () => true });
    expect((await store.load("source-1")).blocks).toEqual([]);
    expect((await store.load("source-2")).blocks).toHaveLength(1);
  });

  it("lets storage errors through", async () => {
    const broken: BlockStore = {
      load: async () => {
        throw new Error("database is down");
      },
      commit: async () => true,
    };
    await expect(setup().sync(calendar(A), { store: broken })).rejects.toThrow("database is down");
  });
});
