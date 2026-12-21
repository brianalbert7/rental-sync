/** A migrated database, sources with synthetic calendars, and workers to run them. */

import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import type { Pool } from "pg";
import { CalendarUnavailable } from "rental-sync";
import { migrate } from "../../src/db/migrations.js";
import { addSource } from "../../src/db/sources.js";
import { PostgresStore } from "../../src/db/store.js";
import { DEFAULT_RETRIES } from "../../src/jobs/queue.js";
import { Worker, type WorkerOptions } from "../../src/jobs/worker.js";
import { Keyring } from "../../src/links.js";
import { createLogger } from "../../src/observability/log.js";
import { Registry, workerMetrics } from "../../src/observability/metrics.js";
import { calendar, stay } from "./contract.js";
import { freshDatabase } from "./db.js";
import { secretsOfLink } from "./exposure.js";

/** Nights years ahead, so "today" never reaches them while these tests are kept. */
export const STAY_1 = stay("stay-1", "2031-05-01", "2031-05-05");
export const STAY_2 = stay("stay-2", "2031-06-10", "2031-06-14");
export const GUEST_UID = "maria.guest-7731@bookings.example.com";
export const GUEST = stay(GUEST_UID, "2031-07-01", "2031-07-08", "SUMMARY:Maria Guest");

export { calendar, stay };

/** A read that waits until the test lets it go. */
export function gate() {
  let open: (text: string) => void = () => {};
  let fail: (error: unknown) => void = () => {};
  let reached: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const text = new Promise<string>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return {
    started,
    open,
    fail,
    read: () => {
      reached();
      return text;
    },
  };
}

export const unavailable = (code: "timeout" | "network" = "timeout") =>
  new CalendarUnavailable({ code, retryable: true });

export async function workerLab() {
  const database = await freshDatabase();
  await migrate(database.pool);
  const keys = new Keyring(new Map([[1, randomBytes(32)]]));
  const store = await PostgresStore.open(database.pool);
  /** What each source's calendar says now: text, or a function for anything else. */
  const feeds = new Map<string, string | (() => Promise<string>)>();
  const reads = new Map<string, number>();
  /** Every line any of this lab's workers logged, at debug level and up. */
  let logs = "";
  const log = createLogger({
    level: "debug",
    component: "worker",
    stream: new Writable({
      write(chunk, _encoding, done) {
        logs += chunk;
        done();
      },
    }),
  });
  /** Shared by this lab's workers, as one process's would be. */
  const registry = new Registry();
  const metrics = workerMetrics(registry);
  /** Every link given to a source, and its identifying parts: never to be logged. */
  const secrets: string[] = [];
  let active = new Map<string, number>();
  let mostAtOnce = 0;

  const inputFor: WorkerOptions["inputFor"] = (source) => ({
    read: async () => {
      reads.set(source.id, (reads.get(source.id) ?? 0) + 1);
      active.set(source.id, (active.get(source.id) ?? 0) + 1);
      mostAtOnce = Math.max(mostAtOnce, active.get(source.id) ?? 0);
      try {
        const feed = feeds.get(source.id);
        if (feed === undefined) throw unavailable("network");
        return typeof feed === "string" ? feed : await feed();
      } finally {
        active.set(source.id, (active.get(source.id) ?? 1) - 1);
      }
    },
  });

  const workers: Worker[] = [];
  const worker = (more: Partial<WorkerOptions> & { pool?: Pool } = {}) => {
    const made = new Worker({
      pool: database.pool,
      keys,
      store,
      inputFor,
      pollMs: 20,
      leaseMs: 3_000,
      // Retries at once in tests, unless a test is about the wait.
      retries: { ...DEFAULT_RETRIES, firstDelayMs: 0 },
      log,
      metrics,
      ...more,
    });
    workers.push(made);
    return made;
  };

  const source = async (id: string, text?: string, more: { everyMinutes?: number } = {}) => {
    await addSource(database.pool, keys, {
      id,
      timeZone: "America/New_York",
      link: `https://calendar.example.com/feeds/${id.replace("/", "-")}`,
      ...more,
    });
    secrets.push(...secretsOfLink(`https://calendar.example.com/feeds/${id.replace("/", "-")}`));
    if (text !== undefined) feeds.set(id, text);
  };

  const blocks = async (id: string) => (await store.load(id)).blocks;
  const jobs = async (id?: string) =>
    (
      await database.pool.query(
        `select id, source_id, kind, status, origin, tries, outcome, failures, release_id,
           run_after <= now() as ready
         from sync_requests ${id ? "where source_id = $1" : ""} order by created_at`,
        id ? [id] : [],
      )
    ).rows;
  const attempts = async (id: string) => store.recent(id, Number.POSITIVE_INFINITY);
  /** Makes every source due now, as if its interval had passed. */
  const due = () =>
    database.pool.query(
      `update sync_sources set state = jsonb_set(state, '{nextAttemptAt}', '"2000-01-01T00:00:00.000Z"')`,
    );

  const pools: Pool[] = [database.pool];
  const newPool = (max?: number) => {
    const made = database.newPool(max);
    pools.push(made);
    return made;
  };

  return {
    ...database,
    newPool,
    logs: () => logs,
    lines: () =>
      logs
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    registry,
    secrets: () => [...secrets, GUEST_UID, "Maria Guest"],
    keys,
    store,
    feeds,
    reads,
    worker,
    workers,
    source,
    blocks,
    jobs,
    attempts,
    due,
    mostAtOnce: () => mostAtOnce,
    resetActive: () => {
      active = new Map();
      mostAtOnce = 0;
    },
    /** Stops every worker and closes every pool, so tests do not use up the server's connections. */
    close: async () => {
      await Promise.all(workers.map((w) => w.stop(1_000)));
      await Promise.all(pools.map((pool) => pool.end().catch(() => {})));
    },
  };
}

export type Lab = Awaited<ReturnType<typeof workerLab>>;
