/**
 * Milestone 6's failure suite, in process, on a real Postgres and a real HTTPS
 * booking site. Each test breaks something (the calendar, the database, a
 * worker, the order of requests) and then checks, by comparing every stored
 * night before and after, that no blocked night opened without an approval,
 * that nothing stays stuck, and that the service recovers by itself once the
 * fault ends.
 *
 * The same faults run against the Docker lab in `bench/lab`, with real
 * processes, a real database stop and timings. This file is the fast version
 * that runs in every CI build.
 */

import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { releaseId } from "../src/api/ids.js";
import { createPool } from "../src/db/pool.js";
import { queueRequest } from "../src/db/requests.js";
import { Worker } from "../src/jobs/worker.js";
import { EMPTY_CALENDAR, type Fault } from "../src/lab/faults.js";
import { Registry, workerMetrics } from "../src/observability/metrics.js";
import { newSource, startApi } from "./support/api.js";
import { expectNothingSensitive } from "./support/exposure.js";
import { faultSite } from "./support/fault-site.js";
import { heldNights, openedNights, waitingNights } from "./support/ledger.js";
import { proxyTo } from "./support/proxy.js";
import { calendar, GUEST, type Lab, STAY_1, STAY_2, stay, workerLab } from "./support/worker.js";

const labs: Lab[] = [];
async function lab() {
  const made = await workerLab();
  labs.push(made);
  return made;
}
afterEach(async () => {
  const done = labs.splice(0);
  await Promise.all(done.map((made) => made.close()));
  for (const made of done) expectNothingSensitive(made.logs(), made.secrets());
});

const FULL = calendar(STAY_1, STAY_2, GUEST);
/** The same calendar from before the guest booked: what an old cached copy says. */
const BEFORE_GUEST = calendar(STAY_1, STAY_2);

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until(check: () => Promise<boolean>, timeoutMs: number, what: string) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** A lab with one source on the fault site, read once while the calendar is whole. */
async function readOnce(timeoutMs = 1_500) {
  const l = await lab();
  const site = await faultSite();
  site.calendar("beach-airbnb", FULL, BEFORE_GUEST);
  await l.source("beach/airbnb", undefined, { link: site.link("beach-airbnb") });
  const worker = l.worker({ inputFor: site.reader(timeoutMs) });
  await worker.runOnce();
  const before = heldNights(await l.blocks("beach/airbnb"));
  expect(before.size).toBe(15);
  return { l, site, worker, before };
}

/** Reads the source again now, whatever its schedule says. */
async function readAgain(l: Lab, worker: Worker, sourceId = "beach/airbnb") {
  await queueRequest(l.pool, sourceId, null);
  await worker.runOnce();
}

async function runningJobs(l: Lab) {
  const { rows } = await l.pool.query(
    "select count(*)::int as n from sync_requests where status in ('running') or lease_token is not null",
  );
  return rows[0].n as number;
}

interface Expected {
  readonly result: "complete" | "incomplete" | "rejected" | "unavailable";
  readonly failure?: string;
  readonly httpStatus?: number;
  /** Whether the read asks a person to approve a release. */
  readonly waits?: boolean;
  /** Either of two results is right, as for a file cut at an unknown point. */
  readonly or?: "incomplete" | "rejected";
}

const MATRIX: readonly [string, Fault, Expected][] = [
  [
    "an outage: 503 with Retry-After",
    { kind: "status", status: 503, retryAfter: "60" },
    { result: "unavailable", failure: "http-status", httpStatus: 503 },
  ],
  [
    "a server error: 500",
    { kind: "status", status: 500 },
    { result: "unavailable", failure: "http-status", httpStatus: 500 },
  ],
  [
    "rate limiting: 429 with Retry-After",
    { kind: "status", status: 429, retryAfter: "120" },
    { result: "unavailable", failure: "http-status", httpStatus: 429 },
  ],
  [
    "a link that stopped working: 404",
    { kind: "status", status: 404 },
    { result: "unavailable", failure: "http-status", httpStatus: 404 },
  ],
  ["a slow answer within the time limit", { kind: "slow", delayMs: 200 }, { result: "complete" }],
  [
    "a slow answer past the time limit",
    { kind: "slow", delayMs: 3_000 },
    { result: "unavailable", failure: "timeout" },
  ],
  [
    "a body that trickles in past the time limit",
    { kind: "drip", everyMs: 200 },
    { result: "unavailable", failure: "timeout" },
  ],
  [
    "a connection that never answers",
    { kind: "hang" },
    { result: "unavailable", failure: "timeout" },
  ],
  ["a sign-in page instead of a calendar", { kind: "sign-in" }, { result: "rejected" }],
  ["half a calendar, cleanly ended", { kind: "half" }, { result: "incomplete", or: "rejected" }],
  [
    "a connection reset halfway",
    { kind: "reset" },
    { result: "unavailable", failure: "cut-short" },
  ],
  ["an empty calendar", { kind: "empty-calendar" }, { result: "complete", waits: true }],
  ["an empty body", { kind: "empty-body" }, { result: "rejected" }],
  ["something that is not a calendar", { kind: "garbage" }, { result: "rejected" }],
  [
    "an old cached copy, without the latest booking",
    { kind: "stale" },
    { result: "complete", waits: true },
  ],
  [
    "a redirect somewhere else",
    { kind: "redirect" },
    { result: "unavailable", failure: "http-status", httpStatus: 302 },
  ],
  ["a calendar far too large", { kind: "huge" }, { result: "unavailable", failure: "too-large" }],
];

describe("every calendar fault, read end to end through HTTPS", { timeout: 60_000 }, () => {
  it.each(MATRIX)(
    "%s: opens no night, and recovers when the calendar is back",
    async (_, fault, expected) => {
      const { l, site, worker, before } = await readOnce();
      site.fault("beach-airbnb", fault);

      // Three reads during the fault: none may open a night.
      for (let read = 0; read < 3; read++) {
        await readAgain(l, worker);
        const now = await l.blocks("beach/airbnb");
        expect(openedNights(before, heldNights(now))).toEqual([]);
      }
      const [last] = await l.attempts("beach/airbnb");
      const allowed = expected.or ? [expected.result, expected.or] : [expected.result];
      expect(allowed).toContain(last?.result);
      if (expected.failure) expect(last?.failure?.code).toBe(expected.failure);
      if (expected.httpStatus) expect(last?.failure?.httpStatus).toBe(expected.httpStatus);
      expect((last?.awaitingApproval ?? 0) > 0).toBe(expected.waits ?? false);
      if (expected.waits) {
        // The guest's nights wait for a person, still blocked.
        expect([...waitingNights(await l.blocks("beach/airbnb"))]).toContain("2031-07-01");
      }
      expect(await runningJobs(l)).toBe(0);

      // The fault ends: the next read is whole, and the waiting release is gone.
      site.fault("beach-airbnb", { kind: "none" });
      await readAgain(l, worker);
      const [recovered] = await l.attempts("beach/airbnb");
      expect(recovered?.result).toBe("complete");
      const after = await l.blocks("beach/airbnb");
      expect(heldNights(after)).toEqual(before);
      expect(after.filter((block) => block.pendingRelease)).toEqual([]);
    },
  );

  it("honours Retry-After: the next scheduled read waits at least that long", async () => {
    const { l, site, worker } = await readOnce();
    site.fault("beach-airbnb", { kind: "status", status: 503, retryAfter: "600" });
    const asked = Date.now();
    await readAgain(l, worker);
    const [last] = await l.attempts("beach/airbnb");
    expect(Date.parse(last?.nextAttemptAt ?? "") - asked).toBeGreaterThanOrEqual(600_000 - 1_000);
    // Not due yet, so the schedule queues nothing.
    await worker.runOnce();
    expect(await l.attempts("beach/airbnb")).toHaveLength(2);
  });

  it("keeps every night through duplicated events and a reused UID, and reports them", async () => {
    const { l, site, worker, before } = await readOnce();
    site.fault("beach-airbnb", { kind: "duplicates" });
    await readAgain(l, worker);
    const [last] = await l.attempts("beach/airbnb");
    expect(last?.issues.length).toBeGreaterThan(0);
    expect(openedNights(before, heldNights(await l.blocks("beach/airbnb")))).toEqual([]);
    // Read again: the same duplicates change nothing more.
    const once = await l.blocks("beach/airbnb");
    await readAgain(l, worker);
    expect(await l.blocks("beach/airbnb")).toEqual(once);
  });
});

describe("database interruptions", { timeout: 60_000 }, () => {
  it("survives losing the database in the middle of a read: retries, saves once, leaves nothing claimed", async () => {
    const { l, site, before } = await readOnce();
    const attemptsBefore = (await l.attempts("beach/airbnb")).length;
    const proxy = await proxyTo(l.url);
    const pool = createPool(proxy.url, { max: 4 });
    const worker = l.worker({ pool, inputFor: site.reader(5_000) });
    site.fault("beach-airbnb", { kind: "slow", delayMs: 600 });
    await queueRequest(l.pool, "beach/airbnb", null);
    worker.start();
    await until(async () => site.requests() >= 2, 5_000, "the read to start");
    await proxy.cut();
    await sleep(1_000);
    await proxy.restore();
    await until(
      async () => (await l.attempts("beach/airbnb")).length > attemptsBefore,
      15_000,
      "the job to finish after the database came back",
    );
    await worker.stop(2_000);
    await pool.end();
    const attempts = await l.attempts("beach/airbnb");
    // Saved once: the try cut off by the outage saved nothing.
    expect(attempts).toHaveLength(attemptsBefore + 1);
    expect(attempts[0]?.result).toBe("complete");
    expect(heldNights(await l.blocks("beach/airbnb"))).toEqual(before);
    expect(await runningJobs(l)).toBe(0);
    const [job] = (await l.jobs("beach/airbnb")).slice(-1);
    expect(job.status).toBe("done");
  });

  it("loses no finished attempt and leaves no source claimed when the database goes away mid-run", async () => {
    const l = await lab();
    const site = await faultSite();
    const ids = Array.from({ length: 24 }, (_, n) => `p${n}/airbnb`);
    for (const id of ids) {
      const name = id.replace("/", "-");
      site.calendar(name, calendar(stay(`${name}-a`, "2031-03-01", "2031-03-04")));
      site.fault(name, { kind: "slow", delayMs: 150 });
      await l.source(id, undefined, { link: site.link(name) });
    }
    const proxy = await proxyTo(l.url);
    const pools = [createPool(proxy.url, { max: 4 }), createPool(proxy.url, { max: 4 })];
    const workers = pools.map((pool) =>
      l.worker({ pool, inputFor: site.reader(2_000), concurrency: 2, leaseMs: 1_500 }),
    );
    for (const worker of workers) worker.start();
    const count = async () =>
      (await l.pool.query("select count(*)::int as n from attempts")).rows[0].n as number;
    await until(async () => (await count()) >= 4, 10_000, "some attempts to finish");
    // The attempts saved before the outage, by ID.
    const saved = (await l.pool.query("select id from attempts order by id")).rows.map((r) => r.id);
    await proxy.cut();
    await sleep(2_000);
    await proxy.restore();
    await until(
      async () => {
        const { rows } = await l.pool.query(
          "select count(distinct source_id)::int as n from attempts where attempt->>'result' = 'complete'",
        );
        return rows[0].n === ids.length;
      },
      30_000,
      "every source to be read after the outage",
    );
    await Promise.all(workers.map((worker) => worker.stop(2_000)));
    await Promise.all(pools.map((pool) => pool.end()));

    const after = (await l.pool.query("select id from attempts")).rows.map((r) => r.id);
    expect(after).toEqual(expect.arrayContaining(saved));
    expect(await runningJobs(l)).toBe(0);
    const { rows } = await l.pool.query(
      "select count(*)::int as n from sync_requests where status not in ('done', 'failed')",
    );
    expect(rows[0].n).toBe(0);
    for (const id of ids) expect(heldNights(await l.blocks(id)).size).toBe(3);
  });
});

describe("worker crashes", { timeout: 60_000 }, () => {
  it("hands a dead worker's job to another once its lease runs out, and opens nothing", async () => {
    const { l, site, before } = await readOnce();
    // This worker takes the job, then is cut off for good mid-read: as good
    // as dead, since nothing it might still try can reach the database.
    const proxy = await proxyTo(l.url);
    const pool = createPool(proxy.url, { max: 2 });
    site.fault("beach-airbnb", { kind: "slow", delayMs: 800 });
    const doomed = new Worker({
      pool,
      keys: l.keys,
      store: l.store,
      inputFor: site.reader(5_000),
      pollMs: 20,
      leaseMs: 1_000,
      metrics: workerMetrics(new Registry()),
    });
    await queueRequest(l.pool, "beach/airbnb", null);
    doomed.start();
    await until(async () => (await runningJobs(l)) === 1, 5_000, "the job to be taken");
    await proxy.cut();

    site.fault("beach-airbnb", { kind: "none" });
    const rescuer = l.worker({ inputFor: site.reader(), leaseMs: 1_000 });
    rescuer.start();
    await until(
      async () => (await l.jobs("beach/airbnb")).at(-1)?.status === "done",
      15_000,
      "another worker to finish the job",
    );
    await rescuer.stop(2_000);
    const job = (await l.jobs("beach/airbnb")).at(-1);
    expect(job.tries).toBe(2);
    expect(job.failures.map((f: { code: string }) => f.code)).toEqual(["lease-expired"]);
    expect(heldNights(await l.blocks("beach/airbnb"))).toEqual(before);
    await doomed.stop(500);
    await pool.end().catch(() => {});
  });
});

describe("concurrent synchronization", { timeout: 60_000 }, () => {
  it("runs 60 sources on 4 workers under mixed faults: each read alone, every job ends, no night opens", async () => {
    const l = await lab();
    const site = await faultSite();
    const faults: Fault[] = [
      { kind: "none" },
      { kind: "slow", delayMs: 100 },
      { kind: "status", status: 503, retryAfter: "60" },
      { kind: "half" },
      { kind: "sign-in" },
      { kind: "empty-calendar" },
      { kind: "reset" },
      { kind: "stale" },
      { kind: "duplicates" },
      { kind: "hang" },
    ];
    const ids = Array.from({ length: 60 }, (_, n) => `prop-${n}/site`);
    for (const id of ids) {
      const name = id.replace("/", "-");
      site.calendar(name, FULL, BEFORE_GUEST);
      await l.source(id, undefined, { link: site.link(name) });
    }
    // A first, whole read for every source.
    const first = Array.from({ length: 4 }, () =>
      l.worker({ pool: l.newPool(5), inputFor: site.reader(500), concurrency: 4 }),
    );
    await Promise.all(first.map((worker) => worker.runOnce()));
    const before = new Map<string, Set<string>>();
    for (const id of ids) before.set(id, heldNights(await l.blocks(id)));
    expect([...before.values()].every((nights) => nights.size === 15)).toBe(true);

    for (const [n, id] of ids.entries())
      site.fault(id.replace("/", "-"), faults[n % faults.length] as Fault);
    for (const id of ids) await queueRequest(l.pool, id, null);
    const workers = Array.from({ length: 4 }, () =>
      l.worker({ pool: l.newPool(5), inputFor: site.reader(500), concurrency: 4 }),
    );
    for (const worker of workers) worker.start();
    await until(
      async () => {
        const { rows } = await l.pool.query(
          "select count(*)::int as n from sync_requests where status in ('queued', 'running')",
        );
        return rows[0].n === 0;
      },
      30_000,
      "every job to end",
    );
    await Promise.all(workers.map((worker) => worker.stop(2_000)));

    // One read of a calendar at a time: the queue allows one sync per source
    // to wait, and the claim lets one worker run it.
    expect(site.mostAtOnce()).toBe(1);
    for (const id of ids) {
      expect(openedNights(before.get(id) ?? new Set(), heldNights(await l.blocks(id)))).toEqual([]);
      expect((await l.attempts(id)).length).toBe(2);
    }
    const { rows } = await l.pool.query(
      "select status, count(*)::int as n from sync_requests group by status order by status",
    );
    expect(rows).toEqual([{ status: "done", n: 120 }]);
  });
});

describe("duplicate and repeated requests", { timeout: 60_000 }, () => {
  /** An API and a worker on the same database, with one source holding a guest's stay. */
  async function apiWithWorker() {
    const api = await startApi();
    const feeds = { text: FULL };
    const registry = new Registry();
    const worker = new Worker({
      pool: api.pool,
      keys: api.keys,
      store: api.store,
      inputFor: () => ({ read: async () => feeds.text }),
      pollMs: 20,
      metrics: workerMetrics(registry),
    });
    const created = await api.call("POST", "/v1/properties/beach/sources", { body: newSource() });
    expect(created.statusCode).toBe(201);
    await worker.runOnce();
    return { api, worker, feeds, registry };
  }

  it("does the work once for 20 identical sync requests sent at once, with or without the same key", async () => {
    const { api, worker } = await apiWithWorker();
    const path = "/v1/properties/beach/sources/airbnb/sync-requests";
    const key = randomBytes(8).toString("hex");
    const sameKey = await Promise.all(
      Array.from({ length: 20 }, () => api.call("POST", path, { key })),
    );
    expect(new Set(sameKey.map((r) => r.statusCode)).size).toBe(1);
    expect(new Set(sameKey.map((r) => r.json().id)).size).toBe(1);
    const otherKeys = await Promise.all(
      Array.from({ length: 20 }, () =>
        api.call("POST", path, { key: randomBytes(8).toString("hex") }),
      ),
    );
    expect(new Set(otherKeys.map((r) => r.json().id))).toEqual(new Set([sameKey[0]?.json().id]));
    expect(await worker.runOnce()).toBe(1);
    const { rows } = await api.pool.query("select count(*)::int as n from attempts");
    expect(rows[0].n).toBe(2);
  });

  it("opens an approved release once, however many times the approval is sent", async () => {
    const { api, worker, feeds, registry } = await apiWithWorker();
    feeds.text = calendar(STAY_1, STAY_2);
    await api.call("POST", "/v1/properties/beach/sources/airbnb/sync-requests");
    await worker.runOnce();
    const releases = (await api.call("GET", "/v1/properties/beach/sources/airbnb/releases")).json();
    const id = releases.items[0].id as string;
    const approve = `/v1/properties/beach/sources/airbnb/releases/${id}/approvals`;
    const sent = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        api.call("POST", approve, {
          key: n % 2 === 0 ? "same-key-0001" : randomBytes(8).toString("hex"),
        }),
      ),
    );
    expect(sent.every((r) => r.statusCode === 202)).toBe(true);
    await worker.runOnce();
    // Sent again after it opened: nothing left to approve.
    const late = await api.call("POST", approve);
    expect(late.statusCode).toBe(404);
    await worker.runOnce();
    expect(await registry.metrics()).toContain("rental_sync_releases_opened_total 1");
    const { rows } = await api.pool.query(
      "select count(*)::int as n from sync_requests where kind = 'approve' and outcome->>'released' = 'true'",
    );
    expect(rows[0].n).toBe(1);
    const blocks = await api.store.load("beach/airbnb");
    expect([...heldNights(blocks.blocks)]).not.toContain("2031-07-01");
    expect(heldNights(blocks.blocks).size).toBe(8);
    await worker.stop(500);
  });
});

/**
 * A small pseudo-random generator, so a failing run can be repeated exactly
 * from its seed (mulberry32).
 */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("unauthorized releases never reopen blocked dates", { timeout: 60_000 }, () => {
  /** Six made-up stays a calendar may hold, in any combination. */
  const STAYS = [
    stay("r-1", "2031-02-01", "2031-02-04"),
    stay("r-2", "2031-02-10", "2031-02-15"),
    stay("r-3", "2031-03-01", "2031-03-03"),
    stay("r-4", "2031-03-20", "2031-03-27"),
    stay("r-5", "2031-04-05", "2031-04-06"),
    stay("r-6", "2031-04-18", "2031-04-22"),
  ];
  const BROKEN: readonly (() => Promise<string>)[] = [
    () => Promise.reject(new Error("socket hang up")),
    () => Promise.resolve(""),
    () => Promise.resolve("<html><body>Sign in</body></html>"),
    () => Promise.resolve(calendar(...STAYS).slice(0, 180)),
    () => Promise.resolve(EMPTY_CALENDAR),
  ];
  const SOURCES = ["villa/airbnb", "villa/vrbo", "villa/booking"];
  const SEEDS = 12;
  const STEPS = 30;

  it(`holds over ${SEEDS} random runs of ${STEPS} steps: feeds change and break, approvals are stale, forged or misdirected`, async () => {
    const report: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed++) {
      const random = seeded(seed);
      const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
      const l = await lab();
      for (const id of SOURCES) await l.source(id, calendar(...STAYS.slice(0, 3)));
      const worker = l.worker();
      await worker.runOnce();
      /** Release IDs seen earlier: approving one later is a stale approval. */
      const seen: string[] = [];
      const counts = { opened: 0, refused: 0 };

      for (let step = 0; step < STEPS; step++) {
        const id = pick(SOURCES);
        const before = new Map<string, Set<string>>();
        for (const s of SOURCES) before.set(s, heldNights(await l.blocks(s)));
        const roll = random();
        /** The nights this step may open: only those of an exactly approved release. */
        const allowed = new Set<string>();
        let action: string;
        if (roll < 0.35) {
          const chosen = STAYS.filter(() => random() < 0.5);
          l.feeds.set(id, calendar(...chosen));
          await queueRequest(l.pool, id, null);
          action = `feed ${chosen.length}`;
        } else if (roll < 0.55) {
          l.feeds.set(id, pick(BROKEN));
          await queueRequest(l.pool, id, null);
          action = "broken";
        } else {
          const blocks = await l.blocks(id);
          const pending = blocks.filter((block) => block.pendingRelease);
          const kind = random();
          let approved: string;
          if (kind < 0.4 && pending.length > 0) {
            const block = pick(pending);
            approved = releaseId(id, block.key, block.pendingRelease as never);
            for (const night of waitingNights([block])) allowed.add(night);
            action = "approve exact";
          } else if (kind < 0.6 && seen.length > 0) {
            approved = pick(seen);
            action = "approve stale";
          } else if (kind < 0.8) {
            approved = `rel_${randomBytes(16).toString("hex")}`;
            action = "approve forged";
          } else {
            // A real release of another source, sent for this one.
            const other = pick(SOURCES.filter((s) => s !== id));
            const theirs = (await l.blocks(other)).find((block) => block.pendingRelease);
            approved = theirs
              ? releaseId(other, theirs.key, theirs.pendingRelease as never)
              : `rel_${randomBytes(16).toString("hex")}`;
            action = "approve misdirected";
          }
          // A stale approval might name a release that is exactly current again.
          if (action === "approve stale") {
            for (const block of pending) {
              if (releaseId(id, block.key, block.pendingRelease as never) === approved) {
                for (const night of waitingNights([block])) allowed.add(night);
              }
            }
          }
          await queueRequest(l.pool, id, approved);
        }
        await worker.runOnce();

        for (const s of SOURCES) {
          const blocks = await l.blocks(s);
          const opened = openedNights(before.get(s) ?? new Set(), heldNights(blocks));
          const unauthorized = opened.filter((night) => s !== id || !allowed.has(night));
          if (unauthorized.length > 0) {
            throw new Error(
              `seed ${seed} step ${step} (${action} on ${id}): ${s} opened ${unauthorized.join(", ")}`,
            );
          }
          if (opened.length > 0) counts.opened++;
          for (const block of blocks) {
            if (block.pendingRelease) {
              const rid = releaseId(s, block.key, block.pendingRelease);
              if (!seen.includes(rid)) seen.push(rid);
            }
          }
        }
        if (action.startsWith("approve") && allowed.size === 0) counts.refused++;
      }
      expect(await runningJobs(l)).toBe(0);
      report.push(
        `seed ${seed}: ${counts.opened} approved openings, ${counts.refused} approvals that could open nothing`,
      );
      await l.close();
      expectNothingSensitive(l.logs(), l.secrets());
      labs.splice(labs.indexOf(l), 1);
    }
    // The runs did exercise both sides: real approvals opened nights, and the
    // others were refused.
    const opened = report.reduce(
      (sum, line) => sum + Number(/: (\d+) approved/.exec(line)?.[1]),
      0,
    );
    const refused = report.reduce(
      (sum, line) => sum + Number(/, (\d+) approvals/.exec(line)?.[1]),
      0,
    );
    console.log(report.join("\n"));
    expect(opened).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(SEEDS);
  }, 120_000);

  it("still opens nothing when the clock jumps forward during an outage", async () => {
    const l = await lab();
    let now = new Date("2030-12-01T12:00:00Z");
    await l.source("beach/airbnb", FULL);
    const worker = l.worker({ now: () => now });
    await worker.runOnce();
    const before = heldNights(await l.blocks("beach/airbnb"));
    l.feeds.set("beach/airbnb", () => Promise.reject(new Error("connect ECONNREFUSED")));
    // Forty days pass in one step, as after a machine slept, with the site down.
    now = new Date("2031-01-10T12:00:00Z");
    await queueRequest(l.pool, "beach/airbnb", null);
    await worker.runOnce();
    l.feeds.set("beach/airbnb", calendar(STAY_1));
    await queueRequest(l.pool, "beach/airbnb", null);
    await worker.runOnce();
    expect(openedNights(before, heldNights(await l.blocks("beach/airbnb")))).toEqual([]);
    expect(waitingNights(await l.blocks("beach/airbnb")).size).toBeGreaterThan(0);
  });
});
