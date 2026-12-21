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
import { inTransaction } from "../db/queryable.js";
import { getSource, readLink, type Source } from "../db/sources.js";
import { commitBlocks, type PostgresStore, recordAttempt } from "../db/store.js";
import { type Keyring, LinkUnreadable } from "../links.js";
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
  /** One JSON-ready line per event. Never given a link, a guest or an error's message. */
  readonly log?: (event: Record<string, unknown>) => void;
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
  readonly id = randomUUID();
  readonly #options: Required<Omit<WorkerOptions, "now" | "random">> &
    Pick<WorkerOptions, "now" | "random">;
  readonly #running = new Map<string, { promise: Promise<boolean>; abort: AbortController }>();
  #stopping = false;
  #loop: Promise<void> | null = null;
  #wake: (() => void) | null = null;

  constructor(options: WorkerOptions) {
    this.#options = {
      concurrency: 4,
      pollMs: 2_000,
      leaseMs: 60_000,
      retries: DEFAULT_RETRIES,
      inputFor: (_source, link, signal) => remoteCalendar(link, { signal, timeoutMs: 15_000 }),
      log: () => {},
      ...options,
    };
  }

  /** Runs until `stop`. */
  start(): void {
    this.#loop ??= (async () => {
      while (!this.#stopping) {
        try {
          await this.#housekeeping();
          this.#fill();
        } catch (error) {
          // The database is away, say. Keep going: the next round may work.
          this.#options.log({ event: "worker-error", code: codeOf(error) });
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
    if ((await Promise.race([this.#loop, deadline])) !== "late") {
      const all = Promise.all([...this.#running.values()].map((job) => job.promise));
      if ((await Promise.race([all, deadline])) !== "late") return;
    }
    // Cancelled jobs give their work back. A database that does not answer
    // could still hold one up, so this waits a moment more, not for ever.
    for (const job of this.#running.values()) job.abort.abort(new Stopping());
    await Promise.race([
      Promise.all([...this.#running.values()].map((job) => job.promise)),
      sleep(2_000),
    ]);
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
    await reap(this.#options.pool, this.#options.retries);
    await enqueueDue(this.#options.pool);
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
      this.#options.log({ event: "worker-error", code: codeOf(error) });
      return false;
    }
    if (!job) return false;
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
      const result = await this.#run(job, abort.signal);
      this.#options.log({
        event: "job",
        job: job.id,
        kind: job.kind,
        try: job.tries,
        ...result,
        ms: Date.now() - started,
      });
    } catch (error) {
      if (error instanceof LeaseLost) {
        this.#options.log({ event: "job-lease-lost", job: job.id, try: job.tries });
      } else if (error instanceof Stopping) {
        await release(this.#options.pool, job).catch(() => {});
        this.#options.log({ event: "job-released", job: job.id });
      } else {
        const code = codeOf(error);
        const status = await retryLater(this.#options.pool, job, code, this.#options.retries, {
          leaseToken: job.leaseToken,
          permanent: error instanceof LinkUnreadable,
        }).catch(() => "lost" as const);
        this.#options.log({ event: "job-failed", job: job.id, try: job.tries, code, next: status });
      }
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  async #run(job: Job, signal: AbortSignal): Promise<Record<string, unknown>> {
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
    const summary = (attempt: Attempt) => ({
      result: attempt.result,
      changes: attempt.changes,
      awaitingApproval: attempt.awaitingApproval,
      failure: attempt.failure?.code ?? null,
      ...(job.kind === "approve" ? { released: approved && saved !== null } : {}),
    });
    let outcome: ReturnType<typeof summary> | null = null;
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
          outcome = summary(attempt);
          await finish(db, job, outcome);
        }),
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

/** A code that is safe to store and log: never an error's message. */
export function codeOf(error: unknown): string {
  if (error instanceof LinkUnreadable) return "link-unreadable";
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_-]{2,40}$/.test(code)) return code;
  return "error";
}
