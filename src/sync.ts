/** One sync of one source: read, plan, save. */

import type { DateRange } from "./dates.js";
import { type FetchFailure, failureOf } from "./failure.js";
import { type FeedReading, type ReadOptions, readFeed } from "./ical/read.js";
import type { FeedIssue } from "./issues.js";
import { type ApproveRelease, type EchoOptions, planSync, type SyncPlan } from "./plan.js";
import type { BlockStore } from "./store.js";
import { dayAt } from "./time-zone.js";

/** Gets the calendar text. `rental-sync/fetch` has one for links; a host can write others. */
export interface CalendarInput {
  /**
   * Throw if the whole file could not be obtained, ideally a `CalendarUnavailable`.
   * Never return part of one.
   */
  read(): Promise<string>;
}

export interface SyncRequest extends ReadOptions {
  readonly sourceId: string;
  readonly input: CalendarInput;
  readonly store: BlockStore;
  readonly approveRelease?: ApproveRelease;
  /** As in `planSync`. `sent` is a function because other sources change it between syncs. */
  readonly echoes?: Omit<EchoOptions, "sent"> & {
    readonly sent: () => Promise<readonly DateRange[]>;
  };
  /** Work everything out but save nothing, to show someone what a sync would do. */
  readonly preview?: boolean;
  /** Default: the system clock. */
  readonly now?: () => Date;
}

export type SyncOutcome =
  /** The calendar could not be obtained. Nothing changed. */
  | { readonly status: "unavailable"; readonly failure: FetchFailure }
  /** The calendar could not be trusted. Nothing changed. */
  | { readonly status: "rejected"; readonly issues: readonly FeedIssue[] }
  /** Another sync saved first. Nothing changed: run this one again. */
  | { readonly status: "superseded" }
  | {
      /**
       * `unchanged`: everything was already right. `preview`: the plan has
       * changes, and they were not saved because a preview was asked for.
       */
      readonly status: "saved" | "unchanged" | "preview";
      readonly reading: Exclude<FeedReading, { status: "rejected" }>;
      readonly plan: SyncPlan;
    };

/** Storage errors are thrown. Anything wrong with the calendar is an outcome. */
export async function syncSource(request: SyncRequest): Promise<SyncOutcome> {
  // Before reading, so that a slow read of an old file cannot be saved over a
  // newer one: the revision will have moved on.
  const { blocks, revision } = await request.store.load(request.sourceId);

  let text: string;
  try {
    text = await request.input.read();
  } catch (error) {
    // Only its safe facts: fetch errors often contain the feed's secret URL.
    return { status: "unavailable", failure: failureOf(error) };
  }

  const reading = readFeed(text, request);
  if (reading.status === "rejected") return { status: "rejected", issues: reading.issues };

  const echoes = request.echoes && { ...request.echoes, sent: await request.echoes.sent() };
  const now = request.now?.() ?? new Date();
  const plan = planSync({
    sourceId: request.sourceId,
    stored: blocks,
    reading,
    now,
    today: dayAt(now, request.propertyTimeZone),
    ...(request.approveRelease ? { approveRelease: request.approveRelease } : {}),
    ...(echoes ? { echoes } : {}),
  });

  const unchanged = plan.changes.length === 0;
  if (request.preview) return { status: unchanged ? "unchanged" : "preview", reading, plan };
  // Also with nothing to save: if another sync saved since, "unchanged" would
  // be about blocks that are no longer there.
  if (!(await request.store.commit(plan, revision))) return { status: "superseded" };
  return { status: unchanged ? "unchanged" : "saved", reading, plan };
}
