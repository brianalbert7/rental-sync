import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { delayAfter } from "../src/history.js";
import {
  CalendarUnavailable,
  freshness,
  MemoryBlockStore,
  MemoryHistoryStore,
  type ScheduledSource,
  syncDue,
} from "../src/index.js";
import { calendar, event, stay } from "./helpers.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GOOD = calendar(stay("a", "2027-06-10", "2027-06-15"));
const PARTLY = calendar(
  event("UID:x", "DTSTART;VALUE=DATE:20270231"),
  stay("a", "2027-06-10", "2027-06-15"),
);
const down = new CalendarUnavailable({ code: "http-status", retryable: true, httpStatus: 503 });

/** Sources whose answers can be changed, and a clock that moves only when told. */
function setup() {
  const [store, history] = [new MemoryBlockStore(), new MemoryHistoryStore()];
  let clock = Date.parse("2027-06-01T00:00:00Z");
  const now = () => new Date(clock);
  const answers: Record<string, string | Error> = {};
  const reads: string[] = [];
  const source = (sourceId: string, more: Partial<ScheduledSource> = {}): ScheduledSource => ({
    sourceId,
    propertyTimeZone: "America/New_York",
    everyMs: HOUR,
    store,
    input: {
      read: async () => {
        reads.push(sourceId);
        const answer = answers[sourceId] ?? GOOD;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    ...more,
  });
  return {
    store,
    history,
    answers,
    reads,
    source,
    now,
    wait: (ms: number) => {
      clock += ms;
    },
    // random: 1 gives the longest wait each time, which makes it exact.
    run: (...sources: ScheduledSource[]) => syncDue(sources, { history, now, random: () => 1 }),
  };
}

describe("syncDue", () => {
  it("reads a new source at once, then only when its time comes", async () => {
    const s = setup();
    expect(await s.run(s.source("one"))).toMatchObject([{ status: "synced" }]);
    s.wait(HOUR - 1);
    expect(await s.run(s.source("one"))).toEqual([{ sourceId: "one", status: "not-due" }]);
    s.wait(1);
    expect(await s.run(s.source("one"))).toMatchObject([{ outcome: { status: "unchanged" } }]);
    expect(s.reads).toHaveLength(2);
  });

  it("retries a failing feed, more and more slowly, then recovers", async () => {
    const s = setup();
    const one = s.source("one");
    await s.run(one);
    const blocks = await s.store.load("one");
    s.wait(HOUR);
    s.answers.one = down;

    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      await s.run(one);
      const state = await s.history.state("one");
      waits.push((Date.parse(state?.nextAttemptAt ?? "") - s.now().getTime()) / MINUTE);
      s.wait((waits.at(-1) ?? 0) * MINUTE);
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(await s.store.load("one")).toEqual(blocks);
    expect((await s.history.state("one"))?.consecutiveFailures).toBe(8);

    s.answers.one = GOOD;
    await s.run(one);
    expect(await s.history.state("one")).toMatchObject({
      consecutiveFailures: 0,
      nextAttemptAt: new Date(s.now().getTime() + HOUR).toISOString(),
    });
  });

  it("reads a feed once more when it has just become partly unreadable", async () => {
    const s = setup();
    const one = s.source("one");
    const waits: number[] = [];
    for (const answer of [GOOD, PARTLY, PARTLY, PARTLY, GOOD, down, PARTLY, PARTLY]) {
      s.answers.one = answer;
      await s.run(one);
      const state = await s.history.state("one");
      waits.push((Date.parse(state?.nextAttemptAt ?? "") - s.now().getTime()) / MINUTE);
      s.wait(HOUR);
    }
    expect(waits).toEqual([60, 1, 60, 60, 60, 1, 1, 60]);
  });

  it("does not let one source stop the others", async () => {
    const s = setup();
    const broken = {
      load: async () => {
        throw new Error("database is down");
      },
      commit: async () => true,
    };
    s.answers.two = down;
    const results = await s.run(
      s.source("one", { store: broken }),
      s.source("two"),
      s.source("three"),
    );
    expect(results).toMatchObject([
      { sourceId: "one", status: "error" },
      { sourceId: "two", outcome: { status: "unavailable" } },
      { sourceId: "three", outcome: { status: "saved" } },
    ]);
    // Nothing was recorded, so it is tried again next time.
    expect(await s.history.state("one")).toBeNull();
  });

  it("runs no more at once than it is told to, and loses none", async () => {
    const s = setup();
    let [running, most] = [0, 0];
    const input = {
      read: async () => {
        most = Math.max(most, ++running);
        await new Promise((done) => setTimeout(done, 2));
        running -= 1;
        return GOOD;
      },
    };
    const sources = Array.from({ length: 10 }, (_, i) => s.source(`s${i}`, { input }));
    const results = await syncDue(sources, { history: s.history, concurrency: 3 });
    expect(most).toBe(3);
    expect(results.map((result) => result.sourceId)).toEqual(sources.map((x) => x.sourceId));
    expect(await syncDue([], { history: s.history })).toEqual([]);
  });

  it("records nothing private", async () => {
    const s = setup();
    s.answers.one = calendar(
      event("UID:guest-pat@example", "SUMMARY:Pat", "DTSTART;VALUE=DATE:20270231"),
      event("UID:guest-pat2@example", "SUMMARY:Pat", "DTSTART;VALUE=DATE:20270232"),
      stay("guest-pat3@example", "2027-06-10", "2027-06-15"),
    );
    await s.run(s.source("one"));
    const [attempt] = await s.history.recent("one", 1);
    expect(attempt).toMatchObject({ result: "incomplete", issues: ["invalid-start"] });
    expect(JSON.stringify(attempt)).not.toMatch(/pat/i);
  });
});

describe("delayAfter", () => {
  const unavailable = (retryable: boolean, retryAfterMs?: number) => ({
    status: "unavailable" as const,
    failure: {
      code: "http-status" as const,
      retryable,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    },
  });

  const failed = (consecutiveFailures: number) => ({
    consecutiveFailures,
    lastReadAt: null,
    lastCompleteAt: null,
  });

  it("waits at least as long as the server asks, even past the normal interval", () => {
    expect(delayAfter(unavailable(true, 5 * MINUTE), failed(0), HOUR, () => 1)).toBe(5 * MINUTE);
    expect(delayAfter(unavailable(true, 3 * HOUR), failed(0), HOUR)).toBe(3 * HOUR);
  });

  it("does not hurry when a person has to fix the link", () => {
    expect(delayAfter(unavailable(false), failed(0), HOUR)).toBe(HOUR);
  });

  it("spreads retries over half of the wait", () => {
    expect(delayAfter(unavailable(true), failed(2), HOUR, () => 0)).toBe(2 * MINUTE);
    expect(delayAfter(unavailable(true), failed(2), HOUR, () => 1)).toBe(4 * MINUTE);
  });

  it("retries a rejected file soon, and a lost race at once", () => {
    expect(delayAfter({ status: "rejected", issues: [] }, null, HOUR, () => 1)).toBe(MINUTE);
    expect(delayAfter({ status: "superseded" }, failed(5), HOUR)).toBe(0);
  });
});

describe("freshness", () => {
  it("follows a source through its life", async () => {
    const s = setup();
    const one = s.source("one");
    const check = async () => freshness(await s.history.state("one"), s.now(), 6 * HOUR);
    expect(await check()).toBe("never-read");

    s.answers.one = down;
    await s.run(one);
    expect(await check()).toBe("never-read");

    s.wait(HOUR);
    s.answers.one = GOOD;
    await s.run(one);
    expect(await check()).toBe("current");

    s.wait(HOUR);
    s.answers.one = PARTLY;
    await s.run(one);
    expect(await check()).toBe("incomplete");

    // Six hours count from the last complete read, not from the partial one.
    s.wait(5 * HOUR);
    await s.run(one);
    expect(await check()).toBe("incomplete");
    s.wait(1);
    expect(await check()).toBe("stale");

    s.answers.one = GOOD;
    s.wait(HOUR);
    await s.run(one);
    expect(await check()).toBe("current");
  });

  it.each([
    ["cannot be downloaded", down],
    ["is an error page", "<html>"],
    ["has no event that can be used", calendar(event("UID:x", "DTSTART;VALUE=DATE:20270231"))],
    ["is partly unreadable", PARTLY],
  ])("is not current when the latest feed %s", async (_name, answer) => {
    const s = setup();
    const one = s.source("one");
    const check = async () => freshness(await s.history.state("one"), s.now(), 6 * HOUR);
    for (const [next, expected] of [
      [GOOD, "current"],
      [answer, "incomplete"],
      [GOOD, "current"],
    ] as const) {
      s.answers.one = next;
      await s.run(one);
      expect(await check()).toBe(expected);
      s.wait(HOUR);
    }
  });

  it("goes stale even if the feed was never once complete", async () => {
    const s = setup();
    const one = s.source("one");
    s.answers.one = PARTLY;
    const since = s.now().toISOString();
    for (let hour = 0; hour < 6; hour++) {
      await s.run(one);
      expect(freshness(await s.history.state("one"), s.now(), 6 * HOUR)).toBe("incomplete");
      s.wait(HOUR);
    }
    s.wait(1);
    await s.run(one);
    expect(freshness(await s.history.state("one"), s.now(), 6 * HOUR)).toBe("stale");
    expect((await s.history.state("one"))?.incompleteSince).toBe(since);
  });
});

it("the main entry point does not need Node", () => {
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.startsWith("node"),
  );
  expect(files.length).toBeGreaterThan(8);
  for (const file of files) {
    expect(readFileSync(new URL(file, src), "utf8")).not.toMatch(/from "(node:|\.+\/node\/)/);
  }
});
