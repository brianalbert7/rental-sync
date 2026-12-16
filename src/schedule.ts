/**
 * Syncs the sources whose time has come.
 *
 * There is no timer here. The host calls `syncDue` every few minutes from
 * whatever it has (cron, a queue, a serverless schedule), and waits between
 * retries are stored, not slept. A process may stop at any moment without
 * losing a retry, and no server time is spent waiting.
 */

import {
  type Attempt,
  attemptOf,
  delayAfter,
  type HistoryStore,
  isDue,
  type SourceState,
} from "./history.js";
import { type SyncOutcome, type SyncRequest, syncSource } from "./sync.js";

export interface ScheduledSource extends Omit<SyncRequest, "preview" | "now"> {
  /** How often to read the feed when all is well. */
  readonly everyMs: number;
}

export interface ScheduleOptions {
  readonly history: HistoryStore;
  /** How many sources to sync at the same time. Default 4. Use 1 with `echoes`. */
  readonly concurrency?: number;
  /** Default: the system clock. */
  readonly now?: () => Date;
  /** From 0 up to 1. Default `Math.random`. */
  readonly random?: () => number;
}

export type ScheduledResult =
  | { readonly sourceId: string; readonly status: "not-due" }
  | {
      readonly sourceId: string;
      readonly status: "synced";
      readonly outcome: SyncOutcome;
      readonly attempt: Attempt;
    }
  /** The host's own storage or code failed. The source is tried again next time. */
  | { readonly sourceId: string; readonly status: "error"; readonly error: unknown };

/** One result per source, in the order given. One source's trouble never stops the others. */
export async function syncDue(
  sources: readonly ScheduledSource[],
  options: ScheduleOptions,
): Promise<ScheduledResult[]> {
  const results: ScheduledResult[] = new Array(sources.length);
  const queue = sources.entries();
  const worker = async () => {
    for (const [index, source] of queue) {
      const { sourceId } = source;
      try {
        const state = await options.history.state(sourceId);
        results[index] = isDue(state, options.now?.() ?? new Date())
          ? await syncAndRecord(source, state, options)
          : { sourceId, status: "not-due" };
      } catch (error) {
        results[index] = { sourceId, status: "error", error };
      }
    }
  };
  const workers = Math.max(1, Math.min(options.concurrency ?? 4, sources.length));
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

async function syncAndRecord(
  source: ScheduledSource,
  state: SourceState | null,
  options: ScheduleOptions,
): Promise<ScheduledResult> {
  const { sourceId, everyMs } = source;
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const outcome = await syncSource({ ...source, now });
  const delay = delayAfter(outcome, state?.consecutiveFailures ?? 0, everyMs, options.random);
  const attempt = attemptOf(sourceId, outcome, startedAt, now(), delay);
  // After the blocks are saved. If this fails, the source looks older than it
  // is and is read again: wrong in the safe direction.
  await options.history.record(attempt);
  return { sourceId, status: "synced", outcome, attempt };
}
