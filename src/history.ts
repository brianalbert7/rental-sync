/** What happened to a source over time: when it last worked, and when to try again. */

import type { FetchFailure } from "./failure.js";
import type { IssueCode } from "./issues.js";
import type { SyncOutcome } from "./sync.js";

/** One sync, without anything private: no link, event IDs or dates of stays. */
export interface Attempt {
  readonly sourceId: string;
  /** ISO instants, like every time here. */
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly result: "complete" | "incomplete" | "rejected" | "unavailable" | "superseded";
  readonly failure: FetchFailure | null;
  /** Each kind of problem found in the feed, once. */
  readonly issues: readonly IssueCode[];
  /** Blocks added, updated and removed. */
  readonly changes: number;
  readonly awaitingApproval: number;
  readonly nextAttemptAt: string;
}

export interface SourceState {
  readonly lastAttemptAt: string;
  /** When the feed was last read and used, completely or not. Null if never. */
  readonly lastReadAt: string | null;
  /** When it was last understood completely. Null if never. */
  readonly lastCompleteAt: string | null;
  /**
   * When the current stretch without a complete read began: the first attempt
   * since the last complete one that was not complete. Null if there is none.
   */
  readonly incompleteSince: string | null;
  /** Attempts in a row that could not use the feed. */
  readonly consecutiveFailures: number;
  readonly nextAttemptAt: string;
}

export interface HistoryStore {
  /** Null for a source never attempted. */
  state(sourceId: string): Promise<SourceState | null>;
  /** Keep the attempt and set the state to `nextState(state, attempt)`, together. */
  record(attempt: Attempt): Promise<void>;
  /** The latest attempts, newest first. */
  recent(sourceId: string, limit: number): Promise<readonly Attempt[]>;
}

export function nextState(before: SourceState | null, attempt: Attempt): SourceState {
  const at = attempt.finishedAt;
  const used = attempt.result === "complete" || attempt.result === "incomplete";
  const failures = before?.consecutiveFailures ?? 0;
  // State saved before `incompleteSince` existed: the last read is the earliest
  // trouble still known.
  const unnoted = before?.lastReadAt !== before?.lastCompleteAt ? before?.lastReadAt : null;
  const troubleSince = before?.incompleteSince ?? unnoted ?? null;
  return {
    lastAttemptAt: at,
    lastReadAt: used ? at : (before?.lastReadAt ?? null),
    lastCompleteAt: attempt.result === "complete" ? at : (before?.lastCompleteAt ?? null),
    incompleteSince:
      attempt.result === "complete"
        ? null
        : (troubleSince ?? (attempt.result === "superseded" ? null : at)),
    // Losing to another sync says nothing about the feed.
    consecutiveFailures: used ? 0 : attempt.result === "superseded" ? failures : failures + 1,
    nextAttemptAt: attempt.nextAttemptAt,
  };
}

/**
 * - `never-read`: nothing is known yet. Do not show the property as free.
 * - `stale`: not read completely for longer than allowed. Bookings may be missing.
 * - `incomplete`: read completely not long ago, but not at the last attempt: it
 *   failed, or some of the feed was not understood.
 * - `current`: read completely at the last attempt.
 */
export type Freshness = "never-read" | "stale" | "incomplete" | "current";

/**
 * How far a source can be trusted now. It cannot see a site that keeps serving
 * an old copy of its own calendar: that looks current from here.
 */
export function freshness(state: SourceState | null, now: Date, staleAfterMs: number): Freshness {
  if (!state?.lastReadAt) return "never-read";
  // Counted from the last complete read, or a feed that is always partly
  // unreadable would never look worse than "incomplete".
  const good = state.lastCompleteAt ?? state.incompleteSince ?? state.lastReadAt;
  if (now.getTime() - Date.parse(good) > staleAfterMs) return "stale";
  return !state.incompleteSince && state.lastReadAt === state.lastCompleteAt
    ? "current"
    : "incomplete";
}

export function isDue(state: SourceState | null, now: Date): boolean {
  return state === null || Date.parse(state.nextAttemptAt) <= now.getTime();
}

const FIRST_RETRY_MS = 60_000;

/**
 * How long to wait before the next attempt.
 *
 * After a failure that may pass: a minute, then about twice as long each time,
 * up to the normal interval. The random part keeps sources that failed together
 * from all coming back together.
 *
 * A feed that has just become partly unreadable is read once more after a
 * minute, since that may pass too. After any other result: the normal interval.
 */
export function delayAfter(
  outcome: SyncOutcome,
  before: Pick<SourceState, "consecutiveFailures" | "lastReadAt" | "lastCompleteAt"> | null,
  everyMs: number,
  random: () => number = Math.random,
): number {
  const failuresBefore = before?.consecutiveFailures ?? 0;
  switch (outcome.status) {
    case "superseded":
      return 0;
    case "rejected":
      // Often an error page sent with status 200, so worth trying again soon.
      return backoff(failuresBefore, everyMs, random);
    case "unavailable": {
      const { retryable, retryAfterMs = 0 } = outcome.failure;
      const wait = retryable ? backoff(failuresBefore, everyMs, random) : everyMs;
      return Math.max(wait, retryAfterMs);
    }
    default: {
      const wasComplete = (before?.lastReadAt ?? null) === (before?.lastCompleteAt ?? null);
      return outcome.reading.status === "incomplete" && wasComplete
        ? backoff(0, everyMs, random)
        : everyMs;
    }
  }
}

function backoff(failuresBefore: number, everyMs: number, random: () => number): number {
  const longest = Math.min(FIRST_RETRY_MS * 2 ** failuresBefore, everyMs);
  return Math.round(longest * (0.5 + random() / 2));
}

export function attemptOf(
  sourceId: string,
  outcome: SyncOutcome,
  startedAt: Date,
  finishedAt: Date,
  delayMs: number,
): Attempt {
  const read = "reading" in outcome ? outcome : null;
  const issues = outcome.status === "rejected" ? outcome.issues : (read?.reading.issues ?? []);
  return {
    sourceId,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    result: read ? read.reading.status : (outcome.status as Attempt["result"]),
    failure: outcome.status === "unavailable" ? outcome.failure : null,
    issues: [...new Set(issues.map((found) => found.code))].sort(),
    changes: read?.plan.changes.length ?? 0,
    awaitingApproval: read?.plan.awaitingApproval.length ?? 0,
    nextAttemptAt: new Date(finishedAt.getTime() + delayMs).toISOString(),
  };
}
