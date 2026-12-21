/** The worker and its queue, on a real Postgres: scheduling, claiming, retries, crashes and releases. */

import type { PoolClient } from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { releaseId } from "../src/api/ids.js";
import { queueRequest } from "../src/db/requests.js";
import {
  backoffMs,
  claim,
  DEFAULT_RETRIES,
  holdLease,
  reap,
  retryLater,
} from "../src/jobs/queue.js";
import { Keyring } from "../src/links.js";
import { expectNothingSensitive } from "./support/exposure.js";
import {
  calendar,
  GUEST,
  GUEST_UID,
  gate,
  type Lab,
  STAY_1,
  STAY_2,
  stay,
  unavailable,
  workerLab,
} from "./support/worker.js";

const labs: Lab[] = [];
async function lab() {
  const made = await workerLab();
  labs.push(made);
  return made;
}
afterEach(async () => {
  const done = labs.splice(0);
  await Promise.all(done.map((made) => made.close()));
  // Every test's logs, whatever it was about: no link, guest or event ID.
  for (const made of done) expectNothingSensitive(made.logs(), made.secrets());
});

/** The ID the API shows for a source's one waiting release. */
async function waitingRelease(l: Lab, sourceId: string) {
  const pending = (await l.blocks(sourceId)).filter((block) => block.pendingRelease);
  expect(pending).toHaveLength(1);
  const block = pending[0] as (typeof pending)[number] & { pendingRelease: object };
  return releaseId(sourceId, block.key, block.pendingRelease as never);
}

/**
 * The pool, except that the first statement starting with `prefix` fails,
 * as a dropped connection would, in the middle of a transaction.
 */
function failingOnce(pool: Lab["pool"], prefix: string) {
  let armed = true;
  return new Proxy(pool, {
    get(target, name) {
      const real = Reflect.get(target, name, target);
      if (typeof real !== "function") return real;
      // The pool's own `query` calls `connect` with a callback: leave that alone.
      if (name !== "connect") return real.bind(target);
      return async (...args: unknown[]) => {
        if (args.length > 0) return (real as (...a: unknown[]) => unknown).apply(target, args);
        const client: PoolClient = await target.connect();
        return new Proxy(client, {
          get(c, key, r) {
            if (key !== "query") return Reflect.get(c, key, r);
            return (text: unknown, ...rest: unknown[]) => {
              if (armed && typeof text === "string" && text.trimStart().startsWith(prefix)) {
                armed = false;
                return Promise.reject(
                  Object.assign(new Error("terminating connection"), { code: "57P01" }),
                );
              }
              return (c.query as (...a: unknown[]) => unknown).call(c, text, ...rest);
            };
          },
        });
      };
    },
  });
}

const nights = (blocks: readonly { ranges: readonly { start: string; end: string }[] }[]) =>
  blocks.flatMap((block) => block.ranges.map((range) => `${range.start}..${range.end}`)).sort();

describe("scheduled synchronization", () => {
  it("reads every enabled source that is due, once, and records what it found", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    await l.source("beach/vrbo", calendar(STAY_2));
    await l.source("cabin/airbnb", calendar(STAY_1, STAY_2));
    expect(await l.worker().runOnce()).toBe(3);

    expect(nights(await l.blocks("cabin/airbnb"))).toEqual([
      "2031-05-01..2031-05-05",
      "2031-06-10..2031-06-14",
    ]);
    const jobs = await l.jobs();
    expect(jobs.map((job) => [job.origin, job.status, job.tries])).toEqual([
      ["schedule", "done", 1],
      ["schedule", "done", 1],
      ["schedule", "done", 1],
    ]);
    expect((await l.jobs("beach/vrbo"))[0].outcome).toEqual({
      result: "complete",
      changes: 1,
      awaitingApproval: 0,
      failure: null,
    });
    expect(await l.attempts("beach/vrbo")).toHaveLength(1);
  });

  it("waits for each source's interval before reading it again", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1), { everyMinutes: 60 });
    const worker = l.worker();
    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(0);
    const [state] = (await l.pool.query("select state from sync_sources")).rows;
    const wait = Date.parse(state.state.nextAttemptAt) - Date.parse(state.state.lastAttemptAt);
    expect(wait).toBe(60 * 60_000);
    await l.due();
    expect(await worker.runOnce()).toBe(1);
    expect(l.reads.get("beach/airbnb")).toBe(2);
  });

  it("leaves disabled sources alone, and skips a job whose source was disabled after it was queued", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    await queueRequest(l.pool, "beach/airbnb", null);
    await l.pool.query("update sources set enabled = false");
    expect(await l.worker().runOnce()).toBe(1);
    expect(l.reads.get("beach/airbnb")).toBeUndefined();
    expect((await l.jobs()).map((job) => [job.status, job.outcome])).toEqual([
      ["done", { skipped: "disabled" }],
    ]);
    expect(await l.worker().runOnce()).toBe(0);
  });

  it("reads a source at once when asked through the API, even before it is due", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    await l.worker().runOnce();
    l.feeds.set("beach/airbnb", calendar(STAY_1, STAY_2));
    await queueRequest(l.pool, "beach/airbnb", null);
    expect(await l.worker().runOnce()).toBe(1);
    expect(await l.blocks("beach/airbnb")).toHaveLength(2);
    expect((await l.jobs()).map((job) => job.origin)).toEqual(["schedule", "api"]);
  });

  it("runs on its own, in the background, until stopped", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    const worker = l.worker();
    worker.start();
    await expect.poll(async () => (await l.jobs())[0]?.status, { timeout: 5_000 }).toBe("done");
    // Asked through the API while it runs: picked up at the next poll.
    await queueRequest(l.pool, "beach/airbnb", null);
    await expect.poll(async () => (await l.jobs())[1]?.status, { timeout: 5_000 }).toBe("done");
    await worker.stop();
  });
});

describe("many workers", () => {
  it("never take the same job: 30 sources, 4 workers with their own connections, each source read once", async () => {
    const l = await lab();
    for (let i = 0; i < 30; i++) await l.source(`p${i % 5}/s${i}`, calendar(STAY_1));
    const workers = Array.from({ length: 4 }, () =>
      l.worker({ pool: l.newPool(4), concurrency: 3 }),
    );
    const ran = await Promise.all(workers.map((worker) => worker.runOnce()));
    expect(ran.reduce((a, b) => a + b, 0)).toBe(30);
    expect([...l.reads.values()]).toEqual(Array(30).fill(1));
    const { rows } = await l.pool.query(
      "select status, tries, count(*)::int as n from sync_requests group by status, tries",
    );
    expect(rows).toEqual([{ status: "done", tries: 1, n: 30 }]);
  });

  it("never work on one source at the same time, even a sync and an approval", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1, STAY_2));
    await l.worker().runOnce();
    l.feeds.set("beach/airbnb", async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return calendar(STAY_1);
    });
    l.resetActive();
    await queueRequest(l.pool, "beach/airbnb", null);
    await queueRequest(l.pool, "beach/airbnb", "rel_xxxxxxxxxxxxxxxxxxxxxx");
    await Promise.all(Array.from({ length: 3 }, () => l.worker({ pool: l.newPool(4) }).runOnce()));
    expect(l.mostAtOnce()).toBe(1);
    expect((await l.jobs()).every((job) => job.status === "done")).toBe(true);
  });

  it("keep sources and properties apart: a hanging, failing or broken source holds up no other", async () => {
    const l = await lab();
    await l.source("beach/slow", undefined);
    await l.source("beach/down", undefined);
    await l.source("beach/broken", calendar(STAY_1));
    await l.source("beach/fine", calendar(STAY_1));
    await l.source("cabin/fine", calendar(STAY_2));
    const slow = gate();
    l.feeds.set("beach/slow", slow.read);
    l.feeds.set("beach/down", () => Promise.reject(unavailable("network")));
    const worker = l.worker({
      concurrency: 2,
      inputFor: (source) => {
        if (source.id === "beach/broken") throw Object.assign(new Error("bug"), { code: "BUG" });
        return {
          read: async () => {
            const feed = l.feeds.get(source.id);
            return typeof feed === "function" ? feed() : (feed as string);
          },
        };
      },
    });
    worker.start();
    // Everything else finishes while one slot waits on the slow calendar.
    await expect
      .poll(async () => (await l.jobs()).filter((job) => job.status === "done").length, {
        timeout: 5_000,
      })
      .toBe(3);
    expect(nights(await l.blocks("cabin/fine"))).toEqual(["2031-06-10..2031-06-14"]);
    expect(nights(await l.blocks("beach/fine"))).toEqual(["2031-05-01..2031-05-05"]);
    const broken = (await l.jobs("beach/broken"))[0];
    expect(broken.failures[0]).toMatchObject({ try: 1, code: "BUG" });
    slow.open(calendar(STAY_2));
    await expect.poll(async () => (await l.jobs("beach/slow"))[0]?.status).toBe("done");
    await worker.stop();
  });
});

describe("retries", () => {
  it("records a calendar that could not be read as an attempt, waits with backoff, and keeps every night", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1, STAY_2));
    const worker = l.worker({ random: () => 0.5 });
    await worker.runOnce();
    l.feeds.set("beach/airbnb", () => Promise.reject(unavailable("timeout")));
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      await l.due();
      // The library's own backoff: about a minute, doubling, with jitter.
      await worker.runOnce();
      const [{ state }] = (await l.pool.query("select state from sync_sources")).rows;
      waits.push(Date.parse(state.nextAttemptAt) - Date.parse(state.lastAttemptAt));
      expect(state.consecutiveFailures).toBe(i + 1);
    }
    expect(waits).toEqual([45_000, 90_000, 180_000, 360_000]);
    expect(nights(await l.blocks("beach/airbnb"))).toHaveLength(2);
    const jobs = await l.jobs();
    expect(jobs.at(-1)).toMatchObject({
      status: "done",
      outcome: { result: "unavailable", failure: "timeout", changes: 0 },
    });
  });

  it("retries a job that failed for the service's own reasons, with backoff, then gives up", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    const failing = l.worker({
      retries: { ...DEFAULT_RETRIES, maxTries: 3, firstDelayMs: 0 },
      inputFor: () => {
        throw Object.assign(new Error("connection lost"), { code: "ECONNRESET" });
      },
    });
    expect(await failing.runOnce()).toBe(3);
    const [job] = await l.jobs();
    expect(job.status).toBe("failed");
    expect(job.tries).toBe(3);
    expect(job.failures.map((f: { try: number; code: string }) => [f.try, f.code])).toEqual([
      [1, "ECONNRESET"],
      [2, "ECONNRESET"],
      [3, "ECONNRESET"],
    ]);
    expect(JSON.stringify(job)).not.toContain("connection lost");
    // Not queued again by the schedule until the source's interval has passed.
    expect(await failing.runOnce()).toBe(0);
  });

  it("waits longer after each failed try, with jitter between half and all of it", () => {
    const at = (random: number) => (tries: number) =>
      backoffMs(tries, { ...DEFAULT_RETRIES, random: () => random });
    expect([1, 2, 3, 4, 5].map(at(1))).toEqual([5_000, 10_000, 20_000, 40_000, 80_000]);
    expect([1, 2, 3].map(at(0))).toEqual([2_500, 5_000, 10_000]);
    expect(at(1)(20)).toBe(15 * 60_000);
  });

  it("puts a retry off until its time", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    const worker = l.worker({
      retries: { ...DEFAULT_RETRIES, firstDelayMs: 60_000, random: () => 0 },
      inputFor: () => {
        throw Object.assign(new Error("x"), { code: "EPIPE" });
      },
    });
    expect(await worker.runOnce()).toBe(1);
    const [job] = await l.jobs();
    expect(job).toMatchObject({ status: "queued", tries: 1, ready: false });
    const { rows } = await l.pool.query(
      "select extract(epoch from run_after - now()) as wait from sync_requests",
    );
    expect(Number(rows[0].wait)).toBeGreaterThan(25);
    expect(Number(rows[0].wait)).toBeLessThanOrEqual(30);
    expect(await worker.runOnce()).toBe(0);
  });

  it("fails at once, without retrying, when a link cannot be decrypted", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    const wrongKeys = new Keyring(new Map([[1, Buffer.alloc(32, 7)]]));
    expect(await l.worker({ keys: wrongKeys }).runOnce()).toBe(1);
    const [job] = await l.jobs();
    expect(job).toMatchObject({ status: "failed", tries: 1 });
    expect(job.failures[0].code).toBe("link-unreadable");
  });
});

describe("a worker that dies or stalls", () => {
  it("leaves its job to another worker once the lease runs out, and nothing is lost", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1, STAY_2));
    await l.worker().runOnce();
    await l.due();
    await l.pool.query("select 1"); // the job below is queued by the next round
    // A worker takes the job and dies: no renewal, no finish.
    const { enqueueDue } = await import("../src/jobs/queue.js");
    await enqueueDue(l.pool);
    const dead = await claim(l.pool, 200);
    expect(dead).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 400));

    l.feeds.set("beach/airbnb", calendar(STAY_1));
    expect(await l.worker().runOnce()).toBe(1);
    const job = (await l.jobs()).at(-1);
    expect(job).toMatchObject({ status: "done", tries: 2 });
    expect(job.failures).toEqual([{ try: 1, code: "lease-expired", at: expect.any(String) }]);
    // STAY_2 vanished: it waits for a person instead of opening.
    expect(await l.blocks("beach/airbnb")).toHaveLength(2);
  });

  it("never lets a stalled worker save over newer work after it lost its lease", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    await l.worker().runOnce();
    await l.due();
    // The first read gets an old copy, the second a newer one: each waits until let go.
    const old = gate();
    const fresh = gate();
    const reads = [old, fresh];
    l.feeds.set("beach/airbnb", () => (reads.shift() as ReturnType<typeof gate>).read());

    // A long lease, so the stalled worker's heartbeat does not notice in time.
    const stalledRun = l.worker({ leaseMs: 600_000 }).runOnce();
    await old.started;
    // Its lease runs out (it was paused, say), and another worker takes over.
    await l.pool.query(
      "update sync_requests set lease_until = now() - interval '1 second' where status = 'running'",
    );
    const takeover = l.worker().runOnce();
    await fresh.started;

    // The stalled worker wakes first, with its old copy. Both loaded the same
    // revision, so only the lease can stop it from saving.
    old.open(calendar(STAY_1, GUEST));
    await stalledRun;
    expect(nights(await l.blocks("beach/airbnb"))).toEqual(["2031-05-01..2031-05-05"]);

    fresh.open(calendar(STAY_1, STAY_2));
    await takeover;
    expect(nights(await l.blocks("beach/airbnb"))).toEqual([
      "2031-05-01..2031-05-05",
      "2031-06-10..2031-06-14",
    ]);
    // The first sync and the takeover, which saved: nothing from the stalled one.
    const attempts = await l.attempts("beach/airbnb");
    expect(attempts.map((attempt) => [attempt.result, attempt.changes])).toEqual([
      ["complete", 1],
      ["complete", 1],
    ]);
  });

  it("refuses any write with a lease token that is no longer current", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1));
    await queueRequest(l.pool, "beach/airbnb", null);
    const first = await claim(l.pool, 100);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await reap(l.pool, { ...DEFAULT_RETRIES, firstDelayMs: 0 });
    const second = await claim(l.pool, 60_000);
    expect(first && second).toBeTruthy();
    const db = await l.pool.connect();
    try {
      expect(await holdLease(db, first as NonNullable<typeof first>)).toBe(false);
      expect(await holdLease(db, second as NonNullable<typeof second>)).toBe(true);
    } finally {
      db.release();
    }
  });

  it("gives back a job it cannot finish when told to stop, untouched", async () => {
    const l = await lab();
    await l.source("beach/airbnb", undefined);
    const hang = gate();
    l.feeds.set("beach/airbnb", hang.read);
    const worker = l.worker();
    worker.start();
    await hang.started;
    await worker.stop(100);
    const [job] = await l.jobs();
    expect(job).toMatchObject({ status: "queued", tries: 0, failures: [] });
    expect(await l.attempts("beach/airbnb")).toEqual([]);
  });
});

describe("blocked nights are never opened by a failure", () => {
  async function withReleaseWaiting(l: Lab) {
    await l.source("beach/airbnb", calendar(STAY_1, GUEST));
    await l.worker().runOnce();
    // The guest's stay vanished from the feed: it waits for a person.
    l.feeds.set("beach/airbnb", calendar(STAY_1));
    await queueRequest(l.pool, "beach/airbnb", null);
    await l.worker().runOnce();
    return waitingRelease(l, "beach/airbnb");
  }

  it("opens an approved release, and only that one", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(STAY_1, STAY_2, GUEST));
    await l.worker().runOnce();
    l.feeds.set("beach/airbnb", calendar(STAY_1));
    await queueRequest(l.pool, "beach/airbnb", null);
    await l.worker().runOnce();
    const pending = (await l.blocks("beach/airbnb")).filter((block) => block.pendingRelease);
    expect(pending).toHaveLength(2);
    const guest = pending.find((block) => block.ranges[0]?.start === "2031-07-01");
    const id = releaseId("beach/airbnb", guest?.key ?? "", guest?.pendingRelease as never);

    await queueRequest(l.pool, "beach/airbnb", id);
    await l.worker().runOnce();
    const job = (await l.jobs()).at(-1);
    expect(job).toMatchObject({ kind: "approve", status: "done", outcome: { released: true } });
    expect(nights(await l.blocks("beach/airbnb"))).toEqual([
      "2031-05-01..2031-05-05",
      "2031-06-10..2031-06-14",
    ]);
  });

  it("opens nothing when the release changed after it was approved", async () => {
    const l = await lab();
    const id = await withReleaseWaiting(l);
    // The guest's stay is back, so the release is gone.
    l.feeds.set("beach/airbnb", calendar(STAY_1, GUEST));
    await queueRequest(l.pool, "beach/airbnb", id);
    await l.worker().runOnce();
    expect((await l.jobs()).at(-1)?.outcome).toMatchObject({ released: false });
    expect(nights(await l.blocks("beach/airbnb"))).toContain("2031-07-01..2031-07-08");
  });

  it.each([
    ["the network fails", () => Promise.reject(unavailable("network"))],
    ["the calendar is cut short", () => Promise.resolve("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n")],
    ["the site sends an error page", () => Promise.resolve("<html>Service unavailable</html>")],
    ["the calendar is empty", () => Promise.resolve(calendar())],
  ])("opens nothing when %s, even for an approved release", async (_, feed) => {
    const l = await lab();
    const id = await withReleaseWaiting(l);
    l.feeds.set("beach/airbnb", feed);
    await queueRequest(l.pool, "beach/airbnb", id);
    await l.worker().runOnce();
    await l.due();
    await l.worker().runOnce();
    expect(nights(await l.blocks("beach/airbnb"))).toEqual([
      "2031-05-01..2031-05-05",
      "2031-07-01..2031-07-08",
    ]);
  });

  it("opens nothing when the database fails while saving an approved release, and opens it on the retry", async () => {
    const l = await lab();
    const id = await withReleaseWaiting(l);
    await queueRequest(l.pool, "beach/airbnb", id);
    const pool = failingOnce(l.pool, "delete from blocks");
    expect(await l.worker({ pool }).runOnce()).toBe(2);
    const job = (await l.jobs()).at(-1);
    expect(job.failures.map((f: { code: string }) => f.code)).toEqual(["57P01"]);
    expect(job).toMatchObject({ status: "done", tries: 2, outcome: { released: true } });
    expect(nights(await l.blocks("beach/airbnb"))).toEqual(["2031-05-01..2031-05-05"]);
  });

  it("still reports a release as opened when the job fails after opening it", async () => {
    const l = await lab();
    const id = await withReleaseWaiting(l);
    await queueRequest(l.pool, "beach/airbnb", id);
    // The nights are saved as open; then recording the attempt fails, and the
    // retry finds no release left to approve.
    const pool = failingOnce(l.pool, "insert into attempts");
    expect(await l.worker({ pool }).runOnce()).toBe(2);
    const job = (await l.jobs()).at(-1);
    expect(job).toMatchObject({ status: "done", tries: 2, outcome: { released: true } });
    expect(nights(await l.blocks("beach/airbnb"))).toEqual(["2031-05-01..2031-05-05"]);
    // Counted once, and logged as opened, by the try that finished the job.
    expect(await l.registry.metrics()).toContain("rental_sync_releases_opened_total 1");
    const done = l.lines().filter((line) => line.event === "job-done" && line.kind === "approve");
    expect(done.map((line) => line.released)).toEqual([true]);
  });

  it("opens an approved release after some of its nights have passed", async () => {
    const l = await lab();
    // A later stay stays in the calendar, so it does not look emptied by July.
    const august = stay("stay-3", "2031-08-01", "2031-08-05");
    await l.source("beach/airbnb", calendar(STAY_1, GUEST, august));
    await l.worker().runOnce();
    l.feeds.set("beach/airbnb", calendar(STAY_1, august));
    await queueRequest(l.pool, "beach/airbnb", null);
    await l.worker().runOnce();
    const id = await waitingRelease(l, "beach/airbnb");
    // The person approves on the third night of the cancelled stay. The
    // release still covers the nights that are left, and the API still shows
    // the release as it was stored.
    await queueRequest(l.pool, "beach/airbnb", id);
    const later = () => new Date("2031-07-03T16:00:00Z");
    await l.worker({ now: later }).runOnce();
    expect((await l.jobs()).at(-1)).toMatchObject({ status: "done", outcome: { released: true } });
    expect(nights(await l.blocks("beach/airbnb"))).toEqual([
      "2031-05-01..2031-05-05",
      "2031-07-01..2031-07-03",
      "2031-08-01..2031-08-05",
    ]);
  });

  it("opens nothing when a worker that lost its approval job wakes up with a calendar that would open it", async () => {
    const l = await lab();
    const id = await withReleaseWaiting(l);
    await queueRequest(l.pool, "beach/airbnb", id);
    const stale = gate();
    const fresh = gate();
    const reads = [stale, fresh];
    l.feeds.set("beach/airbnb", () => (reads.shift() as ReturnType<typeof gate>).read());

    // The first worker reads, and stalls; its lease runs out.
    const stalled = l.worker({ leaseMs: 600_000 }).runOnce();
    await stale.started;
    await l.pool.query(
      "update sync_requests set lease_until = now() - interval '1 second' where status = 'running'",
    );
    // Another takes the approval over, and finds the guest is back.
    const takeover = l.worker().runOnce();
    await fresh.started;
    fresh.open(calendar(STAY_1, GUEST));
    await takeover;
    // The first wakes with its old copy, where the stay is still cancelled.
    stale.open(calendar(STAY_1));
    await stalled;

    expect(nights(await l.blocks("beach/airbnb"))).toContain("2031-07-01..2031-07-08");
    expect((await l.jobs()).at(-1)).toMatchObject({ status: "done", outcome: { released: false } });
  });

  it("never lets a source be removed while a worker saves for it, so no block is left behind", async () => {
    const l = await lab();
    await l.source("beach/airbnb", undefined);
    const held = gate();
    l.feeds.set("beach/airbnb", held.read);
    const run = l.worker().runOnce();
    await held.started;
    // Removed while its calendar is being read (the API allows it: no blocks yet).
    await l.pool.query("delete from sources where id = 'beach/airbnb'");
    held.open(calendar(STAY_1, GUEST));
    await run;
    expect(await l.blocks("beach/airbnb")).toEqual([]);
    expect(await l.attempts("beach/airbnb")).toEqual([]);
  });

  it("does not deadlock when a source is removed just as a worker saves for it", async () => {
    const l = await lab();
    await l.source("beach/airbnb", undefined);
    await queueRequest(l.pool, "beach/airbnb", null);
    const job = await claim(l.pool, 60_000);
    if (!job) throw new Error("no job");
    // The API's removal, as it runs: it locks the source first.
    const api = await l.pool.connect();
    const worker = await l.pool.connect();
    try {
      await api.query("begin");
      await api.query("select enabled from sources where id = 'beach/airbnb' for update");
      // The worker starts saving, and waits for the source.
      await worker.query("begin");
      const holding = holdLease(worker, job);
      await expect
        .poll(async () => {
          const { rows } = await l.pool.query(
            "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
          );
          return rows[0].n;
        })
        .toBe(1);
      // The removal goes on: its cascade deletes the job row.
      await api.query("delete from sources where id = 'beach/airbnb'");
      await api.query("commit");
      expect(await holding).toBe(false);
      await worker.query("rollback");
    } finally {
      api.release();
      worker.release();
    }
  });

  it("hands a job over, and does not stay taken, when a newer request arrives just as it is given back", async () => {
    const l = await lab();
    await l.source("beach/airbnb", undefined);
    await queueRequest(l.pool, "beach/airbnb", null);
    const job = await claim(l.pool, 60_000);
    if (!job) throw new Error("no job");
    // A newer request, not yet committed when the job is given back.
    const api = await l.pool.connect();
    try {
      await api.query("begin");
      await api.query(
        "insert into sync_requests (source_id, kind) values ('beach/airbnb', 'sync')",
      );
      const giving = retryLater(
        l.pool,
        job,
        "error",
        { ...DEFAULT_RETRIES, firstDelayMs: 0 },
        {
          leaseToken: job.leaseToken,
        },
      );
      await expect
        .poll(async () => {
          const { rows } = await l.pool.query(
            "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
          );
          return rows[0].n;
        })
        .toBe(1);
      await api.query("commit");
      expect(await giving).toBe("replaced");
    } finally {
      api.release();
    }
    const jobs = await l.jobs("beach/airbnb");
    expect(jobs.map((j: { status: string }) => j.status).sort()).toEqual(["done", "queued"]);
  });
});

describe("what the worker keeps and logs", () => {
  it("never holds a link, a guest's name or an event ID in jobs, history or logs", async () => {
    const l = await lab();
    await l.source("beach/airbnb", calendar(GUEST));
    const worker = l.worker();
    await worker.runOnce();
    l.feeds.set("beach/airbnb", () =>
      Promise.reject(new Error(`could not read https://calendar.example.com/feeds/beach-airbnb`)),
    );
    await l.due();
    await worker.runOnce();
    const kept = JSON.stringify([
      await l.jobs(),
      (await l.pool.query("select * from attempts")).rows,
      (await l.pool.query("select * from sync_sources")).rows,
    ]);
    expectNothingSensitive(`${kept}\n${l.logs()}`, [
      "calendar.example.com",
      "feeds/beach-airbnb",
      GUEST_UID,
      "Maria",
    ]);
    // The second read threw an error that names the link: the library counts
    // it as the calendar being unavailable, and the line holds only its code.
    expect(l.lines().map((line) => [line.event, line.result, line.failure])).toEqual([
      ["sync-attempt", "complete", null],
      ["job-done", "complete", null],
      ["sync-attempt", "unavailable", "unknown"],
      ["job-done", "unavailable", "unknown"],
    ]);
  });
});
