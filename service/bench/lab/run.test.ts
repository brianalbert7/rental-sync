/**
 * Load runs and fault drills against the running Docker lab: `npm run
 * lab:bench`, after `docker compose up --build --wait` on a fresh lab. It
 * writes `bench/results/lab.json` and prints a summary.
 *
 * Load: 100, 1,000 and 5,000 generated calendars on the made-up booking site,
 * each read with 1 and then 4 workers (2 jobs at once per worker). Measured
 * from the database's own times: how long the queue takes to drain, and how
 * long jobs wait and run.
 *
 * Drills: each fault from `src/lab/faults.ts` on the generated calendars, the
 * database stopped for 60 s in the middle of a run, and a worker killed in the
 * middle of a run. Each checks, from every stored night before and after, that
 * no night opened, and measures how long the service took to recover by
 * itself once the fault ended.
 *
 * Synthetic calendars only: the made-up site's generated listings. It takes
 * about 15 minutes, and is not part of CI's normal runs.
 */

import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { machine } from "../machine.js";
import { percentile, round } from "../timing.js";

const SERVICE = fileURLToPath(new URL("../../", import.meta.url));
const API = "http://127.0.0.1:3000";
const run = promisify(execFile);

const compose = (...args: string[]) =>
  execFileSync("docker", ["compose", ...args], { cwd: SERVICE, encoding: "utf8" }).trim();
const composeAsync = (...args: string[]) =>
  run("docker", ["compose", ...args], { cwd: SERVICE, encoding: "utf8" });

/** One query through psql in the database container: rows of tab-separated text. */
async function sql(query: string): Promise<string[][]> {
  const { stdout } = await composeAsync(
    "exec",
    "-T",
    "postgres",
    "psql",
    "-U",
    "rental_sync",
    "-d",
    "rental_sync",
    "-At",
    "-F",
    "\t",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    query,
  );
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
}
const one = async (query: string) => (await sql(query))[0]?.[0] ?? "";

const token = () => compose("exec", "-T", "seed", "cat", "/lab-client/api-token");

/** The booking site's admin port, which is not published: asked from inside its container. */
async function site(method: string, path: string) {
  const { stdout } = await composeAsync(
    "exec",
    "-T",
    "bookings",
    "node",
    "-e",
    `fetch("http://127.0.0.1:8080${path}",{method:"${method}"}).then(async r=>{const t=await r.text();if(!r.ok){console.error(t);process.exit(1)}console.log(t)})`,
  );
  return JSON.parse(stdout) as Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until<T>(
  check: () => Promise<T | false>,
  timeoutMs: number,
  what: string,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== false) return value;
    if (Date.now() > end) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(500);
  }
}

/** Sends a request to the API, once more after a dropped connection (Docker's port forwarding drops some). */
async function api(method: string, path: string, body?: unknown, auth = token()) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${API}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${auth}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) };
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(250);
    }
  }
}

/** Runs `work` on every item, `width` at a time. */
async function inParallel<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) await work(items[next++] as T);
    }),
  );
}

const sourceId = (n: number) => `load-${n}/gen`;
const inSet = (ids: readonly string[]) => `(${ids.map((id) => `'${id}'`).join(",")})`;

/** Adds generated calendars `from` to `to` through the API, as a client would. */
async function addGenerated(from: number, to: number) {
  const auth = token();
  const numbers = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  await inParallel(numbers, 12, async (n) => {
    const answer = await api(
      "POST",
      `/v1/properties/load-${n}/sources`,
      {
        name: "gen",
        timeZone: "America/New_York",
        link: `https://bookings.example/feeds/gen-${n}.ics`,
      },
      auth,
    );
    if (answer.status !== 201 && answer.status !== 409) {
      throw new Error(`Adding load-${n}: ${answer.status} ${JSON.stringify(answer.body)}`);
    }
  });
}

/** Makes the given sources due now, as if their interval had passed. Returns the database's time. */
async function makeDue(where: string): Promise<string> {
  const at = await one("select clock_timestamp()");
  await sql(
    `update sync_sources set state = jsonb_set(state, '{nextAttemptAt}', '"2000-01-01T00:00:00.000Z"') where ${where}`,
  );
  return at;
}

/** Waits until every source in `where` has a job queued at or after `since` that ended. */
async function drained(where: string, count: number, since: string, timeoutMs: number) {
  await until(
    async () => {
      const done = Number(
        await one(
          `select count(distinct source_id) from sync_requests
           where source_id in (select source_id from sync_sources where ${where})
             and created_at >= '${since}' and status in ('done', 'failed')`,
        ),
      );
      const open = Number(
        await one(
          `select count(*) from sync_requests where status in ('queued', 'running')
           and source_id in (select source_id from sync_sources where ${where})`,
        ),
      );
      return done >= count && open === 0 ? true : false;
    },
    timeoutMs,
    `${count} sources to be read`,
  );
}

interface Spread {
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}
const spread = (values: number[]): Spread => {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: round(percentile(sorted, 50), 1),
    p95: round(percentile(sorted, 95), 1),
    p99: round(percentile(sorted, 99), 1),
    max: round(sorted.at(-1) ?? Number.NaN, 1),
  };
};

/** Times of the jobs queued at or after `since`, from the database's own clock, in ms. */
async function jobTimes(where: string, since: string) {
  const rows = await sql(
    `select extract(epoch from started_at - created_at) * 1000,
            extract(epoch from finished_at - started_at) * 1000,
            extract(epoch from finished_at - '${since}'::timestamptz) * 1000
     from sync_requests
     where source_id in (select source_id from sync_sources where ${where})
       and created_at >= '${since}' and status = 'done'`,
  );
  const waits = rows.map((r) => Number(r[0]));
  const runs = rows.map((r) => Number(r[1]));
  const ends = rows.map((r) => Number(r[2]));
  return {
    jobs: rows.length,
    waitMs: spread(waits),
    runMs: spread(runs),
    drainMs: Math.max(...ends),
  };
}

/** Each source's nights from today on, from the database. */
async function nights(where: string): Promise<Map<string, Set<string>>> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await sql(
    `select b.source_id, r->>'start', r->>'end' from blocks b, jsonb_array_elements(b.ranges) r
     where b.source_id in (select source_id from sync_sources where ${where})`,
  );
  const held = new Map<string, Set<string>>();
  for (const [source = "", start = "", end = ""] of rows) {
    const set = held.get(source) ?? new Set<string>();
    for (let day = start; day < end; day = nextDay(day)) if (day >= today) set.add(day);
    held.set(source, set);
  }
  return held;
}
const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The nights held before and not now, by source. Empty when nothing opened. */
function opened(before: Map<string, Set<string>>, after: Map<string, Set<string>>) {
  const found: string[] = [];
  for (const [source, held] of before) {
    const now = after.get(source) ?? new Set();
    for (const night of held) if (!now.has(night)) found.push(`${source} ${night}`);
  }
  return found;
}

/**
 * What the reads since `since` found: each source's latest read, by result or
 * failure code, counted. Its latest only: a source may also have been read
 * once more by its own schedule (a retry after an earlier failure), and that
 * is the service working, not a second answer.
 */
async function outcomes(where: string, since: string) {
  const rows = await sql(
    `select what, count(*) from (
       select distinct on (a.source_id) coalesce(a.attempt->'failure'->>'code', a.attempt->>'result') as what
       from attempts a where a.source_id in (select source_id from sync_sources where ${where})
         and (a.attempt->>'startedAt')::timestamptz >= '${since}'
       order by a.source_id, a.id desc) latest
     group by 1 order by 1`,
  );
  return Object.fromEntries(rows.map(([what = "", n = "0"]) => [what, Number(n)]));
}

const stuck = async () =>
  Number(
    await one(
      "select count(*) from sync_requests where status = 'running' or lease_token is not null",
    ),
  );

async function scaleWorkers(count: number) {
  compose(
    "up",
    "--detach",
    "--no-deps",
    "--no-recreate",
    "--wait",
    "--scale",
    `worker=${count}`,
    "worker",
  );
  // Running containers, and a heartbeat from each since now (workers beat
  // every 10 s): a worker that was killed keeps its old row for a while, and
  // must not count.
  const from = await one("select clock_timestamp()");
  await until(
    async () => {
      const running = compose("ps", "--quiet", "--status", "running", "worker")
        .split("\n")
        .filter(Boolean).length;
      const beating = Number(
        await one(`select count(*) from workers where seen_at > '${from}'::timestamptz`),
      );
      return running === count && beating >= count ? true : false;
    },
    60_000,
    `${count} workers to report`,
  );
}

const results: Record<string, unknown> = {
  machine: machine(),
  load: [] as unknown[],
  drills: [] as unknown[],
};
const save = () =>
  writeFileSync(
    new URL("../results/lab.json", import.meta.url),
    `${JSON.stringify(results, null, 2)}\n`,
  );

describe("the Docker lab under load and faults", () => {
  it("is running, healthy, and starts from the made-up site's normal state", async () => {
    const health = await fetch(`${API}/readyz`).catch(() => null);
    if (health?.status !== 200) {
      throw new Error("Start the lab first: docker compose up --build --wait (in service/).");
    }
    await site("POST", "/reset");
    await site("DELETE", "/faults");
    await scaleWorkers(2);
    expect(await stuck()).toBe(0);
  });

  const SIZES = [100, 1_000, 5_000];
  const loads = SIZES.map((size, i) => [size, SIZES[i - 1] ?? 0] as const);
  it.each(loads)(
    "reads %i calendars with 1 and with 4 workers",
    async (size, previous) => {
      const where = "source_id like 'load-%'";
      const addStarted = Date.now();
      await addGenerated(previous + 1, size);
      const addMs = Date.now() - addStarted;
      // New sources are due at once: wait for their first reads to finish.
      await until(
        async () =>
          Number(
            await one(`select count(*) from sync_sources where ${where} and state is not null`),
          ) >= size &&
          Number(
            await one(`select count(*) from sync_requests where status in ('queued','running')`),
          ) === 0
            ? true
            : false,
        15 * 60_000,
        "the first reads",
      );
      for (const workers of [1, 4]) {
        await scaleWorkers(workers);
        const since = await makeDue(where);
        await drained(where, size, since, 30 * 60_000);
        const times = await jobTimes(where, since);
        const row = {
          calendars: size,
          workers,
          jobsAtOnce: workers * 2,
          ...(workers === 1 ? { added: size - previous, addSeconds: round(addMs / 1000, 1) } : {}),
          drainSeconds: round(times.drainMs / 1000, 1),
          // Calendars, not jobs: a retry by a source's own schedule is not extra work done.
          perSecond: Math.round((size * 1000) / times.drainMs),
          jobs: times.jobs,
          queueWaitMs: times.waitMs,
          jobMs: times.runMs,
          outcomes: await outcomes(where, since),
        };
        (results.load as unknown[]).push(row);
        save();
        // A source may be read twice in the window, by its own retry schedule.
        expect(times.jobs).toBeGreaterThanOrEqual(size);
        expect(row.outcomes).toEqual({ complete: size });
        expect(await stuck()).toBe(0);
      }
      await scaleWorkers(2);
    },
    60 * 60_000,
  );

  /** Drills read the first 200 generated calendars, or 12 for faults that take the whole time limit. */
  const DRILL = Array.from({ length: 200 }, (_, i) => sourceId(i + 1));
  const SLOW_DRILL = DRILL.slice(0, 12);

  /**
   * `waits`: whether the fault should leave releases waiting for a person.
   * "during": an empty calendar or an old copy makes nights look cancelled.
   * "after": duplicated events claim extra nights, and once the calendar is
   * normal again those wait to be released, like any cancellation.
   */
  async function drill(
    name: string,
    fault: string,
    ids: readonly string[],
    waits: "no" | "during" | "after" = "no",
  ) {
    const where = `source_id in ${inSet(ids)}`;
    const waitingNow = async () =>
      Number(
        await one(`select count(*) from blocks where ${where} and pending_release is not null`),
      );
    const waitingBefore = await waitingNow();
    const before = await nights(where);
    await site("POST", `/faults/${fault}?listings=gen`);
    const faultFrom = await makeDue(where);
    const started = Date.now();
    await drained(where, ids.length, faultFrom, 10 * 60_000);
    const duringMs = Date.now() - started;
    const during = await outcomes(where, faultFrom);
    const waiting = (await waitingNow()) - waitingBefore;
    const openedDuring = opened(before, await nights(where));

    await site("DELETE", "/faults");
    const recoverFrom = await makeDue(where);
    await drained(where, ids.length, recoverFrom, 10 * 60_000);
    const recovery = await jobTimes(where, recoverFrom);
    const after = await outcomes(where, recoverFrom);
    const openedAfter = opened(before, await nights(where));
    const waitingAfter = (await waitingNow()) - waitingBefore;
    const row = {
      drill: name,
      calendars: ids.length,
      during,
      faultRoundSeconds: round(duringMs / 1000, 1),
      releasesWaitingDuring: waiting,
      releasesWaitingAfter: waitingAfter,
      nightsOpened: openedDuring.length + openedAfter.length,
      recoveredSeconds: round(recovery.drainMs / 1000, 1),
      after,
      stuckJobs: await stuck(),
    };
    (results.drills as unknown[]).push(row);
    save();
    expect(openedDuring).toEqual([]);
    expect(openedAfter).toEqual([]);
    expect(after).toEqual({ complete: ids.length });
    expect(row.stuckJobs).toBe(0);
    expect(waiting > 0).toBe(waits === "during");
    if (waits === "after") expect(waitingAfter).toBeGreaterThan(0);
    else expect(waitingAfter).toBe(0);
    return row;
  }

  it.each([
    ["Outage: 503 with Retry-After", "status-503", "no"],
    ["Server error: 500", "status-500", "no"],
    ["Rate limited: 429", "status-429", "no"],
    ["Link gone: 404", "status-404", "no"],
    ["Slow: 2 s, within the 15 s limit", "slow", "no"],
    ["Sign-in page instead of a calendar", "sign-in", "no"],
    ["Half a calendar", "half", "no"],
    ["Connection reset halfway", "reset", "no"],
    ["Empty calendar", "empty-calendar", "during"],
    ["Empty body", "empty-body", "no"],
    ["Not a calendar", "garbage", "no"],
    ["Old cached copy (stale)", "stale", "during"],
    ["Redirect elsewhere", "redirect", "no"],
    ["Far too large", "huge", "no"],
    // Last of these, since the releases it leaves wait for a person.
    ["Duplicated events, a reused UID", "duplicates", "after"],
  ] as const)(
    "drill: %s",
    async (name, fault, waits) => {
      await drill(name, fault, DRILL, waits);
    },
    15 * 60_000,
  );

  it.each([
    ["Too slow: 30 s, past the 15 s limit", "too-slow"],
    ["Trickling body, past the limit", "drip"],
    ["No answer at all", "hang"],
  ] as const)(
    "drill: %s",
    async (name, fault) => {
      const row = await drill(name, fault, SLOW_DRILL);
      expect(row.during).toEqual({ timeout: SLOW_DRILL.length });
    },
    15 * 60_000,
  );

  /**
   * A run in progress, then something breaks: returns what was saved before,
   * so the drill can check none of it is lost.
   */
  async function midRun(ids: readonly string[]) {
    const where = `source_id in ${inSet(ids)}`;
    const before = await nights(where);
    // Each read takes 2 s, so the run is still going when the fault lands.
    await site("POST", "/faults/slow?listings=gen");
    const since = await makeDue(where);
    await until(
      async () =>
        Number(
          await one(
            `select count(*) from attempts where (attempt->>'startedAt')::timestamptz >= '${since}'`,
          ),
        ) >= 4
          ? true
          : false,
      60_000,
      "the run to get going",
    );
    const saved = (await sql("select id from attempts order by id")).map((r) => r[0]);
    return { where, before, since, saved };
  }

  async function settled(
    where: string,
    ids: readonly string[],
    since: string,
    saved: (string | undefined)[],
    before: Map<string, Set<string>>,
  ) {
    await drained(where, ids.length, since, 10 * 60_000);
    const kept = new Set((await sql("select id from attempts")).map((r) => r[0]));
    const lost = saved.filter((id) => !kept.has(id));
    const nightsOpened = opened(before, await nights(where));
    await site("DELETE", "/faults");
    return { lost, nightsOpened, stuckJobs: await stuck() };
  }

  it(
    "drill: the database stops for 60 s in the middle of a run",
    async () => {
      const ids = DRILL.slice(0, 60);
      const { where, before, since, saved } = await midRun(ids);
      compose("stop", "postgres");
      await sleep(60_000);
      const readyDuring = (await fetch(`${API}/readyz`).catch(() => null))?.status ?? 0;
      compose("start", "postgres");
      const startedAt = Date.now();
      await until(
        async () =>
          (await fetch(`${API}/readyz`).catch(() => null))?.status === 200 ? true : false,
        120_000,
        "the API to be ready",
      );
      const apiReadyMs = Date.now() - startedAt;
      const backAt = await one("select clock_timestamp()");
      const end = await settled(where, ids, since, saved, before);
      const seconds = async (query: string) => round(Number(await one(query)), 1);
      const firstRead = await seconds(
        `select extract(epoch from min((attempt->>'finishedAt')::timestamptz) - '${backAt}'::timestamptz)
       from attempts where (attempt->>'finishedAt')::timestamptz > '${backAt}' and ${where}`,
      );
      const allRead = await seconds(
        `select extract(epoch from max(finished_at) - '${backAt}'::timestamptz) from sync_requests
       where created_at >= '${since}' and ${where}`,
      );
      const row = {
        drill: "Database stopped for 60 s mid-run",
        calendars: ids.length,
        attemptsSavedBefore: saved.length,
        attemptsLost: end.lost.length,
        apiReadyDuringOutage: readyDuring === 200,
        apiReadyAfterSeconds: round(apiReadyMs / 1000, 1),
        firstReadAfterSeconds: firstRead,
        allReadAfterSeconds: allRead,
        nightsOpened: end.nightsOpened.length,
        stuckJobs: end.stuckJobs,
      };
      (results.drills as unknown[]).push(row);
      save();
      expect(end.lost).toEqual([]);
      expect(end.nightsOpened).toEqual([]);
      expect(end.stuckJobs).toBe(0);
      expect(readyDuring).toBe(503);
    },
    20 * 60_000,
  );

  it(
    "drill: a worker is killed in the middle of a run",
    async () => {
      const ids = DRILL.slice(0, 60);
      const { where, before, since, saved } = await midRun(ids);
      const victim = compose("ps", "--quiet", "worker").split("\n")[0] as string;
      const held = Number(await one("select count(*) from sync_requests where status = 'running'"));
      execFileSync("docker", ["kill", "--signal", "KILL", victim]);
      const killedAt = await one("select clock_timestamp()");
      const end = await settled(where, ids, since, saved, before);
      const allRead = Number(
        await one(
          `select extract(epoch from max(finished_at) - '${killedAt}'::timestamptz) from sync_requests
           where created_at >= '${since}' and ${where}`,
        ),
      );
      const reaped = await sql(
        `select count(*) from sync_requests where created_at >= '${since}' and failures @> '[{"code":"lease-expired"}]'`,
      );
      const row = {
        drill: "Worker killed (SIGKILL) mid-run",
        calendars: ids.length,
        jobsRunningAtKill: held,
        jobsTakenBackAfterLease: Number(reaped[0]?.[0] ?? 0),
        allReadAfterSeconds: round(allRead, 1),
        attemptsLost: end.lost.length,
        nightsOpened: end.nightsOpened.length,
        stuckJobs: end.stuckJobs,
      };
      (results.drills as unknown[]).push(row);
      save();
      expect(end.lost).toEqual([]);
      expect(end.nightsOpened).toEqual([]);
      expect(end.stuckJobs).toBe(0);
      // Docker does not restart a container killed by hand; `up` starts it again.
      await scaleWorkers(2);
    },
    20 * 60_000,
  );

  it(
    "removes the generated calendars, leaving the lab as it was",
    async () => {
      // Straight from the database, and only the generated `load-` rows. The
      // API rightly refuses to remove a calendar that still holds nights (409)
      // until a person approves each release: that is the rule this whole run
      // checks, and 25,000 approvals would only slow the clean-up down.
      await sql(
        `begin;
         delete from sources where id like 'load-%';
         delete from blocks where source_id like 'load-%';
         delete from attempts where source_id like 'load-%';
         delete from sync_sources where source_id like 'load-%';
         commit;`,
      );
      await site("DELETE", "/faults");
      expect(Number(await one("select count(*) from sources"))).toBe(4);
      save();
      console.log(JSON.stringify(results, null, 2));
    },
    30 * 60_000,
  );
});
