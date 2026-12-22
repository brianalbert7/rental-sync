/**
 * The worker: queues syncs that are due, takes jobs, and runs each one with
 * the library, every write behind a check that its lease is still its own.
 *
 * Isolation: the unit of work is one source. A job reads one calendar and
 * writes only that source's blocks and history; the unique index on running
 * jobs keeps a second worker off it; and anything that goes wrong in a job,
 * from a hanging download to a bug, ends that job alone. Properties share
 * nothing at all here: they meet only when availability is read.
 */

import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  type Attempt,
  type BlockStore,
  type CalendarInput,
  type HistoryStore,
  type PendingRelease,
  type ReleaseProposal,
  type SyncPlan,
  subtractRanges,
  syncDue,
} from "rental-sync";
import { remoteCalendar } from "rental-sync/fetch";
import { releaseId } from "../api/ids.js";
import { outboundFor, ownCalendarIds } from "../db/outbound.js";
import { inTransaction } from "../db/queryable.js";
import { getSource, readLink, type Source } from "../db/sources.js";
import { commitBlocks, type PostgresStore, recordAttempt } from "../db/store.js";
import { type Keyring, LinkUnreadable } from "../links.js";
import { bounded } from "../observability/bounded.js";
import { codeOf, type Logger, silentLogger, VERSION } from "../observability/log.js";
import {
  type JobEnd,
  Registry,
  type WorkerMetrics,
  workerMetrics,
} from "../observability/metrics.js";
import { outboundNights } from "../outbound.js";
import {
  claim,
  DEFAULT_RETRIES,
  enqueueDue,
  finish,
  holdLease,
  type Job,
  type RetryPolicy,
  reap,
  release,
  renew,
  retryLater,
} from "./queue.js";

export interface WorkerOptions {
  /** Default: a new random one. Given, so the logger can carry it from the start. */
  readonly id?: string;
  readonly pool: Pool;
  readonly keys: Keyring;
  readonly store: PostgresStore;
  /** Jobs at once in this process. Default 4. */
  readonly concurrency?: number;
  /** How often to look for work when there is none. Default 2 s. */
  readonly pollMs?: number;
  /** How long a job is ours without renewing. Renewed every third of it. Default 60 s. */
  readonly leaseMs?: number;
  readonly retries?: RetryPolicy;
  /** How to read a source's calendar. Default: download its link. Tests give synthetic ones. */
  readonly inputFor?: (source: Source, link: string, signal: AbortSignal) => CalendarInput;
  /** Structured logs. Never given a link, a guest or an error's message. Default: none. */
  readonly log?: Logger;
  /** Counters for `/metrics`. Default: kept, but not served. */
  readonly metrics?: WorkerMetrics;
  /**
   * How long one round of housekeeping (heartbeat, reaping, scheduling) may
   * take before the loop goes on without it. Default 20 s. The loop then keeps
   * turning, and stays live, while the database is stuck.
   */
  readonly housekeepingTimeoutMs?: number;
  /** How old the last round, or the last reach of the database, may be for the probes. Default 60 s. */
  readonly healthWindowMs?: number;
  /** For the library's clock and jitter. */
  readonly now?: () => Date;
  readonly random?: () => number;
}

/** The lease was lost: someone else may have the job now. Write nothing. */
class LeaseLost extends Error {
  override readonly name = "LeaseLost";
}

/** The worker is stopping: give the job back. */
class Stopping extends Error {
  override readonly name = "Stopping";
}

export class Worker {
  readonly id: string;
  readonly #options: Required<Omit<WorkerOptions, "now" | "random" | "id">> &
    Pick<WorkerOptions, "now" | "random">;
  readonly #running = new Map<string, { promise: Promise<boolean>; abort: AbortController }>();
  #stopping = false;
  #loop: Promise<void> | null = null;
  #wake: (() => void) | null = null;
  /** When the loop last went round, and when housekeeping last reached the database. */
  #loopAt = 0;
  #databaseAt = 0;
  #beatAt = 0;
  readonly #round: () => Promise<void>;

  constructor(options: WorkerOptions) {
    this.id = options.id ?? randomUUID();
    this.#options = {
      concurrency: 4,
      pollMs: 2_000,
      leaseMs: 60_000,
      retries: DEFAULT_RETRIES,
      inputFor: (_source, link, signal) => remoteCalendar(link, { signal, timeoutMs: 15_000 }),
      log: silentLogger,
      metrics: workerMetrics(new Registry()),
      housekeepingTimeoutMs: 20_000,
      healthWindowMs: 60_000,
      ...options,
    };
    this.#round = bounded(() => this.#housekeeping(), this.#options.housekeepingTimeoutMs);
  }

  /**
   * For the worker's probes. Live: the loop went round recently, so it is not
   * stuck. It never waits on the database for longer than the housekeeping
   * limit, so a slow or unreachable database cannot make it look dead: that
   * is for readiness. Ready: it reached the database recently and is not
   * stopping.
   */
  health(at = Date.now()): { live: boolean; ready: boolean } {
    const { pollMs, healthWindowMs, housekeepingTimeoutMs } = this.#options;
    const window = Math.max(healthWindowMs, 3 * pollMs, housekeepingTimeoutMs + 2 * pollMs);
    const started = this.#loop !== null;
    return {
      live: started && !this.#stopping ? at - this.#loopAt < window : started,
      ready: started && !this.#stopping && at - this.#databaseAt < window,
    };
  }

  /** Runs until `stop`. */
  start(): void {
    this.#loopAt = Date.now();
    this.#loop ??= (async () => {
      this.#options.log.info({ event: "worker-started", concurrency: this.#options.concurrency });
      while (!this.#stopping) {
        this.#loopAt = Date.now();
        try {
          await this.#round();
          this.#fill();
        } catch (error) {
          // The database is away, say. Keep going: the next round may work.
          this.#loopError(error);
        }
        if (this.#stopping) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.#options.pollMs);
          this.#wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    })();
  }

  /**
   * Stops taking jobs and waits for those running, up to `timeoutMs`. Jobs
   * still running then are given back untouched, for another worker.
   */
  async stop(timeoutMs = 10_000): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    // The limit counts from now, housekeeping in progress included.
    const deadline = sleep(timeoutMs).then(() => "late" as const);
    const finished = async () => {
      if ((await Promise.race([this.#loop, deadline])) === "late") return false;
      const all = Promise.all([...this.#running.values()].map((job) => job.promise));
      return (await Promise.race([all, deadline])) !== "late";
    };
    if (!(await finished())) {
      // Cancelled jobs give their work back. A database that does not answer
      // could still hold one up, so this waits a moment more, not for ever.
      for (const job of this.#running.values()) job.abort.abort(new Stopping());
      await Promise.race([
        Promise.all([...this.#running.values()].map((job) => job.promise)),
        sleep(2_000),
      ]);
    }
    await this.#leave();
  }

  /** A clean stop removes the heartbeat at once, so the worker is not counted as alive. */
  async #leave() {
    await Promise.race([
      this.#options.pool.query("delete from workers where id = $1", [this.id]).catch(() => {}),
      sleep(1_000),
    ]);
    this.#options.log.info({ event: "worker-stopped" });
  }

  /**
   * One line and one count per attempt, once it is saved: built from the
   * library's `Attempt`, which holds codes and numbers only.
   */
  #attempted(attempt: Attempt, log: Logger) {
    const seconds = (Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt)) / 1000;
    const failure = attempt.failure?.code ?? "none";
    this.#options.metrics.attempts.inc({ result: attempt.result, failure });
    this.#options.metrics.attemptSeconds.observe({ result: attempt.result }, Math.max(0, seconds));
    log[attempt.result === "complete" ? "info" : "warn"](
      {
        event: "sync-attempt",
        result: attempt.result,
        failure: attempt.failure?.code ?? null,
        ...(attempt.failure?.httpStatus ? { httpStatus: attempt.failure.httpStatus } : {}),
        issues: attempt.issues,
        changes: attempt.changes,
        awaitingApproval: attempt.awaitingApproval,
        ms: Math.round(seconds * 1000),
        nextAttemptAt: attempt.nextAttemptAt,
      },
      `calendar read: ${attempt.result}`,
    );
  }

  #loopError(error: unknown) {
    const code = codeOf(error);
    this.#options.metrics.loopErrors.inc({ code });
    this.#options.log.error({ event: "worker-error", err: error }, "worker round failed");
  }

  /** One round, for tests and one-off runs: queue what is due, then run jobs until none are left. */
  async runOnce(): Promise<number> {
    await this.#housekeeping();
    let ran = 0;
    for (;;) {
      const took = (await Promise.all(this.#fill())).filter(Boolean).length;
      if (took === 0) return ran;
      ran += took;
    }
  }

  async #housekeeping() {
    const { pool, metrics } = this.#options;
    await this.#beat();
    const reaped = await reap(pool, this.#options.retries);
    if (reaped > 0) {
      metrics.reaped.inc(reaped);
      this.#options.log.warn({ event: "leases-expired", jobs: reaped }, "took back expired jobs");
    }
    await enqueueDue(pool);
    this.#databaseAt = Date.now();
  }

  /** Every 10 s at most: "this worker is alive", for `rental_sync_workers_alive`. */
  async #beat() {
    if (this.#stopping || Date.now() - this.#beatAt < 10_000) return;
    await this.#options.pool.query(
      `insert into workers (id, concurrency, version) values ($1, $2, $3)
       on conflict (id) do update set seen_at = now()`,
      [this.id, this.#options.concurrency, VERSION.slice(0, 32)],
    );
    // A stop that began meanwhile may already have removed the row: a late
    // write must not bring a stopped worker back to life for 30 s.
    if (this.#stopping) {
      await this.#options.pool.query("delete from workers where id = $1", [this.id]);
      return;
    }
    this.#beatAt = Date.now();
    // Rows of workers that died long ago go, so the table stays small.
    await this.#options.pool.query("delete from workers where seen_at < now() - interval '1 day'");
  }

  /**
   * Fills each free slot with an attempt to take a job. Each resolves true if
   * it took and ran one. Not awaited by the loop, so a long job never holds up
   * the others.
   */
  #fill(): Promise<boolean>[] {
    const room = this.#options.concurrency - this.#running.size;
    return Array.from({ length: room }, () => {
      const slot = randomUUID();
      const abort = new AbortController();
      const promise = this.#take(abort).then((took) => {
        this.#running.delete(slot);
        // A slot came free after real work: look for more at once. After an
        // empty claim, wait for the next poll, so an idle worker stays quiet.
        if (took && !this.#stopping) this.#wake?.();
        return took;
      });
      this.#running.set(slot, { promise, abort });
      return promise;
    });
  }

  /** Claims a job and runs it. Resolves either way: one job's trouble is its own. */
  async #take(abort: AbortController): Promise<boolean> {
    if (this.#stopping) return false;
    let job: Job | null;
    try {
      job = await claim(this.#options.pool, this.#options.leaseMs);
    } catch (error) {
      this.#loopError(error);
      return false;
    }
    if (!job) return false;
    const { log: root, metrics } = this.#options;
    // Every line about this job carries these, to find them together.
    const log = root.child({
      job: job.id,
      source: job.sourceId,
      kind: job.kind,
      try: job.tries,
      ...(job.requestId ? { request: job.requestId } : {}),
    });
    metrics.claimed.inc({ kind: job.kind });
    metrics.running.inc();
    const ended = (end: JobEnd) => metrics.ended.inc({ kind: job.kind, end });
    const started = Date.now();
    const heartbeat = setInterval(() => {
      renew(this.#options.pool, job, this.#options.leaseMs).then(
        (ours) => {
          if (!ours) abort.abort(new LeaseLost());
        },
        // A renewal that fails is retried at the next beat; if all fail,
        // the lease runs out and the writes below are refused.
        () => {},
      );
    }, this.#options.leaseMs / 3);
    try {
      const result = await this.#run(job, abort.signal, log);
      ended("done");
      if ("released" in result && result.released) metrics.releasesOpened.inc();
      log.info({ event: "job-done", ...result, ms: Date.now() - started }, "job done");
    } catch (error) {
      if (error instanceof LeaseLost) {
        ended("lease-lost");
        log.warn({ event: "job-lease-lost" }, "lost the job's lease: wrote nothing more");
      } else if (error instanceof Stopping) {
        await release(this.#options.pool, job).catch(() => {});
        ended("given-back");
        log.info({ event: "job-given-back" }, "stopping: gave the job back");
      } else {
        const code = codeOf(error);
        const next = await retryLater(this.#options.pool, job, code, this.#options.retries, {
          leaseToken: job.leaseToken,
          permanent: error instanceof LinkUnreadable,
        }).catch(() => "lost" as const);
        ended(next === "lost" ? "lease-lost" : next);
        log[next === "failed" ? "error" : "warn"](
          { event: "job-failed", err: error, next, ms: Date.now() - started },
          next === "retry" ? "job failed: will try again" : "job failed",
        );
      }
    } finally {
      clearInterval(heartbeat);
      metrics.running.dec();
    }
    return true;
  }

  async #run(job: Job, signal: AbortSignal, log: Logger): Promise<JobSummary> {
    const { pool, keys, store } = this.#options;
    const stopIfAborted = () => {
      if (signal.aborted) throw signal.reason;
    };

    const source = await getSource(pool, job.sourceId);
    if (!source?.enabled) {
      // Disabled since it was queued (a removed source takes its jobs with it).
      await inTransaction(pool, async (db) => {
        if (!(await holdLease(db, job))) throw new LeaseLost();
        await finish(db, job, { skipped: "disabled" });
      });
      return { skipped: "disabled" };
    }
    const link = await readLink(pool, keys, source.id);
    if (link === null) throw new LeaseLost();
    // Our own events, if a site sends them back, are recognised by these IDs.
    const own = await ownCalendarIds(pool, source.propertyId);
    // For a site that copies what it imports under new IDs: what we send it.
    const sentTo = source.copiesImports ? await outboundFor(pool, source.id) : null;
    const read = this.#options.inputFor(source, link, signal);

    let approved = false;
    let saved: SyncPlan | null = null;
    /** The releases waiting when the job began, as the API showed them. */
    const waiting = new Map<string, PendingRelease>();
    const fenced: BlockStore = {
      load: async (id) => {
        const loaded = await store.load(id);
        for (const block of loaded.blocks) {
          if (block.pendingRelease) waiting.set(block.key, block.pendingRelease);
        }
        return loaded;
      },
      // The lease is checked in the same transaction as the save: a worker that
      // lost its job, while paused or cut off, can never save over newer work.
      commit: (plan, revision) =>
        inTransaction(pool, async (db) => {
          stopIfAborted();
          if (!(await holdLease(db, job))) throw new LeaseLost();
          const ok = await commitBlocks(db, plan, revision);
          if (ok) saved = plan;
          // Kept with the save, so a retry after a later failure still knows
          // the nights were opened.
          if (ok && approved) {
            await db.query(
              `update sync_requests set outcome = coalesce(outcome, '{}') || '{"released":true}'
               where id = $1`,
              [job.id],
            );
          }
          return ok;
        }),
    };
    const summary = (attempt: Attempt): JobSummary => ({
      result: attempt.result,
      changes: attempt.changes,
      awaitingApproval: attempt.awaitingApproval,
      failure: attempt.failure?.code ?? null,
      ...(job.kind === "approve" ? { released: approved && saved !== null } : {}),
    });
    let outcome: JobSummary | null = null;
    const history: HistoryStore = {
      // The job is due by being taken: a person asked, or the schedule did.
      state: async (id) => {
        const state = await store.state(id);
        return state && { ...state, nextAttemptAt: new Date(0).toISOString() };
      },
      // The attempt, the source's state and the job's end: one transaction.
      record: (attempt) =>
        inTransaction(pool, async (db) => {
          stopIfAborted();
          if (!(await holdLease(db, job))) throw new LeaseLost();
          await recordAttempt(db, attempt);
          const summed = summary(attempt);
          const released = await finish(db, job, summed);
          outcome = job.kind === "approve" ? { ...summed, released } : summed;
        }).then(() => this.#attempted(attempt, log)),
      recent: (id, limit) => store.recent(id, limit),
    };

    const [result] = await syncDue(
      [
        {
          sourceId: source.id,
          input: {
            // Ends when the job is cut short, even if this input does not
            // listen for it: a stop must never wait on a calendar.
            read: () => {
              stopIfAborted();
              return Promise.race([read.read(), aborted(signal)]);
            },
          },
          store: fenced,
          propertyTimeZone: source.timeZone,
          everyMs: source.everyMinutes * 60_000,
          ownCalendarIds: own,
          // Always on, so that a mark made while the site was thought to copy
          // decays after the grace period once it is not: with nothing sent,
          // nothing new is marked, and old marks expire.
          echoes: {
            sent: async () => {
              // Only what the site can have downloaded: never if it never did,
              // and nothing while its calendar answers 503.
              if (sentTo?.lastServedAt == null) return [];
              const nights = await outboundNights(
                pool,
                sentTo,
                this.#options.now?.() ?? new Date(),
              );
              return nights.neverRead > 0 ? [] : nights.ranges;
            },
          },
          ...(job.kind === "approve"
            ? {
                // Only the release that was approved, and only if it is still
                // exactly the same: same block, reason, nights and start.
                approveRelease: (proposal) => {
                  const same = isApproved(proposal, waiting.get(proposal.key), job.releaseId);
                  if (same) approved = true;
                  return same;
                },
              }
            : {}),
        },
      ],
      {
        history,
        concurrency: 1,
        ...(this.#options.now ? { now: this.#options.now } : {}),
        ...(this.#options.random ? { random: this.#options.random } : {}),
      },
    );
    if (result?.status === "error") throw result.error;
    if (outcome === null) throw new Error("The job ended without recording an attempt.");
    return outcome;
  }
}

/** What a job's outcome says, in the database and in its log line. */
export type JobSummary =
  | {
      readonly result: Attempt["result"];
      readonly changes: number;
      readonly awaitingApproval: number;
      readonly failure: string | null;
      readonly released?: boolean;
    }
  | { readonly skipped: "disabled" };

/**
 * Whether a release the planner proposes now is the one a person approved.
 * The approved ID names the release as it was stored when they looked. The
 * proposal may be smaller since, as nights pass or another event covers some
 * of them, so it is compared with that stored release: the same ID, reason,
 * start and warning, and no night that was not in it. Anything else is a
 * different question, and opens nothing.
 */
export function isApproved(
  proposal: ReleaseProposal,
  stored: PendingRelease | undefined,
  approvedId: string | null,
): boolean {
  return (
    stored !== undefined &&
    approvedId !== null &&
    releaseId(proposal.sourceId, proposal.key, stored) === approvedId &&
    proposal.reason === stored.reason &&
    proposal.since === stored.since &&
    proposal.wholeFeedVanished === stored.wholeFeedVanished &&
    proposal.ranges.length > 0 &&
    subtractRanges(proposal.ranges, stored.ranges).length === 0
  );
}

/** Rejects with the signal's reason once it is aborted. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export { codeOf };
