/** One sync of one source: read, plan, save. */

import { type FeedReading, type ReadOptions, readFeed } from "./ical/read.js";
import type { FeedIssue } from "./issues.js";
import { type ApproveRelease, planSync, type SyncPlan } from "./plan.js";
import type { BlockStore } from "./store.js";
import { dayAt } from "./time-zone.js";

/** Gets the calendar text. How is up to the host; Rental Sync makes no requests itself yet. */
export interface CalendarInput {
  /** Throw if the whole file could not be obtained. Never return part of one. */
  read(): Promise<string>;
}

export interface SyncRequest extends ReadOptions {
  readonly sourceId: string;
  readonly input: CalendarInput;
  readonly store: BlockStore;
  readonly approveRelease?: ApproveRelease;
  /** Default: the system clock. */
  readonly now?: () => Date;
}

export type SyncOutcome =
  /** The calendar could not be obtained. Nothing changed. */
  | { readonly status: "unavailable" }
  /** The calendar could not be trusted. Nothing changed. */
  | { readonly status: "rejected"; readonly issues: readonly FeedIssue[] }
  /** Another sync saved first. Nothing changed: run this one again. */
  | { readonly status: "superseded" }
  | {
      /** `unchanged` means the feed was read and everything was already right. */
      readonly status: "saved" | "unchanged";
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
  } catch {
    // Not passed on: fetch errors often contain the feed's secret URL.
    return { status: "unavailable" };
  }

  const reading = readFeed(text, request);
  if (reading.status === "rejected") return { status: "rejected", issues: reading.issues };

  const now = request.now?.() ?? new Date();
  const plan = planSync({
    sourceId: request.sourceId,
    stored: blocks,
    reading,
    now,
    today: dayAt(now, request.propertyTimeZone),
    ...(request.approveRelease ? { approveRelease: request.approveRelease } : {}),
  });

  if (plan.changes.length === 0) return { status: "unchanged", reading, plan };
  if (!(await request.store.commit(plan, revision))) return { status: "superseded" };
  return { status: "saved", reading, plan };
}
