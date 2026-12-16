/**
 * Decides what one read of one source changes. Pure: no clock, network or
 * storage, so the same inputs always give the same plan.
 *
 * The rule everything here serves: new nights are blocked at once, but a night
 * is reopened only when the caller approves that exact release.
 */

import {
  type CalendarDate,
  compareText,
  type DateRange,
  intersectRanges,
  mergeRanges,
  rangesFrom,
  rangesKey,
  subtractRanges,
} from "./dates.js";
import type { FeedReading, Withdrawal } from "./ical/read.js";

export type ReleaseReason = "missing" | "dates-changed" | Withdrawal["reason"];

/** Nights the source stopped claiming, still blocked until someone approves. */
export interface PendingRelease {
  readonly reason: ReleaseReason;
  /** When a complete read first stopped claiming them, as an ISO instant. */
  readonly since: string;
  readonly ranges: readonly DateRange[];
  /**
   * Every upcoming block of the source disappeared in the same read. That looks
   * more like a wrong or broken feed than like cancellations.
   */
  readonly wholeFeedVanished: boolean;
}

/** Nights blocked because of one event of one source. What a host stores. */
export interface ExternalBlock {
  readonly sourceId: string;
  /** Unique within the source. */
  readonly key: string;
  /** Everything blocked, including nights waiting to be released. */
  readonly ranges: readonly DateRange[];
  readonly pendingRelease: PendingRelease | null;
}

/**
 * Nights this source no longer claims. Approving them removes this source's
 * block only: another source or the owner may still need the same nights.
 */
export interface ReleaseProposal extends PendingRelease {
  /** Names the block, the reason and the exact nights. Any change gives a new id. */
  readonly id: string;
  readonly sourceId: string;
  readonly key: string;
}

export interface BlockChange {
  readonly kind: "add" | "update" | "remove";
  readonly key: string;
  readonly before: ExternalBlock | null;
  readonly after: ExternalBlock | null;
  /** Nights this change blocks that this block did not already block. */
  readonly blocked: readonly DateRange[];
  /** Nights this change stops this block from blocking. */
  readonly released: readonly DateRange[];
}

export interface SyncPlan {
  readonly sourceId: string;
  readonly changes: readonly BlockChange[];
  /** Releases that need a decision. Their nights stay blocked. */
  readonly awaitingApproval: readonly ReleaseProposal[];
  /** True when the feed was rejected or incomplete, so absence from it was ignored. */
  readonly releasesWithheld: boolean;
}

export type ApproveRelease = (proposal: ReleaseProposal) => boolean;

export interface PlanInput {
  readonly sourceId: string;
  /** Every block stored for this source, and no others. */
  readonly stored: readonly ExternalBlock[];
  readonly reading: FeedReading;
  readonly now: Date;
  /** Today at the property. Earlier nights are history and are never released. */
  readonly today: CalendarDate;
  /** Default: approve nothing. */
  readonly approveRelease?: ApproveRelease;
}

/** Approves the releases someone reviewed, by id. A release that has changed since is not approved. */
export function approveReleases(ids: Iterable<string>): ApproveRelease {
  const approved = new Set(ids);
  return (proposal) => approved.has(proposal.id);
}

export function planSync(input: PlanInput): SyncPlan {
  const { sourceId, reading, today } = input;
  const stored = indexStored(input);
  if (reading.status === "rejected") {
    return { sourceId, changes: [], awaitingApproval: [], releasesWithheld: true };
  }

  const complete = reading.status === "complete";
  const approve = input.approveRelease ?? (() => false);
  const claims = new Map(reading.claims.map((claim) => [claim.key, claim.ranges]));
  const withdrawals = new Map(reading.withdrawals.map(({ key, reason }) => [key, reason]));
  const claimedNights = mergeRanges(reading.claims.flatMap((claim) => claim.ranges));
  const upcoming = [...stored.values()].filter((b) => rangesFrom(b.ranges, today).length > 0);
  const wholeFeedVanished = upcoming.length > 0 && !upcoming.some((b) => claims.has(b.key));

  const changes: BlockChange[] = [];
  const awaitingApproval: ReleaseProposal[] = [];

  for (const key of [...new Set([...stored.keys(), ...claims.keys()])].sort(compareText)) {
    const before = stored.get(key) ?? null;
    const claim = claims.get(key) ?? [];
    const held = before?.ranges ?? [];
    let ranges = mergeRanges([...held, ...claim]);
    const unclaimed = rangesFrom(subtractRanges(held, claim), today);
    let pendingRelease = unclaimed.length > 0 ? (before?.pendingRelease ?? null) : null;

    if (complete && unclaimed.length > 0) {
      // Another event of this same feed still holds these nights, so dropping
      // them here opens nothing. This is how a feed that renames its events
      // settles by itself.
      const covered = intersectRanges(unclaimed, claimedNights);
      ranges = subtractRanges(ranges, covered);
      const opening = subtractRanges(unclaimed, covered);

      if (opening.length === 0) {
        pendingRelease = null;
      } else {
        const reason = claims.has(key) ? "dates-changed" : (withdrawals.get(key) ?? "missing");
        pendingRelease = continuePending(before?.pendingRelease ?? null, {
          reason,
          since: input.now.toISOString(),
          ranges: opening,
          wholeFeedVanished: wholeFeedVanished && reason === "missing",
        });
        const proposal: ReleaseProposal = {
          ...pendingRelease,
          ranges: opening,
          id: JSON.stringify([sourceId, key, reason, rangesKey(opening)]),
          sourceId,
          key,
        };
        if (approve(proposal)) {
          ranges = subtractRanges(ranges, opening);
          pendingRelease = null;
        } else {
          awaitingApproval.push(proposal);
        }
      }
    }

    const after = ranges.length > 0 ? { sourceId, key, ranges, pendingRelease } : null;
    if (sameBlock(before, after)) continue;
    changes.push({
      kind: before === null ? "add" : after === null ? "remove" : "update",
      key,
      before,
      after,
      blocked: subtractRanges(ranges, held),
      released: subtractRanges(held, ranges),
    });
  }

  return { sourceId, changes, awaitingApproval, releasesWithheld: !complete };
}

/** The blocks after a plan. For stores that replace a source's blocks whole, and for tests. */
export function applyPlan(stored: readonly ExternalBlock[], plan: SyncPlan): ExternalBlock[] {
  const blocks = new Map(stored.map((block) => [block.key, block]));
  for (const change of plan.changes) {
    if (change.after) blocks.set(change.key, change.after);
    else blocks.delete(change.key);
  }
  return [...blocks.values()].sort((a, b) => compareText(a.key, b.key));
}

/** Keep the first date of a release that is still the same one, so a host can see how long it has waited. */
function continuePending(known: PendingRelease | null, found: PendingRelease): PendingRelease {
  const same =
    known !== null &&
    known.reason === found.reason &&
    // Fewer nights is normal: they pass, day by day.
    subtractRanges(found.ranges, known.ranges).length === 0;
  return same ? known : found;
}

function indexStored({ sourceId, stored }: PlanInput): Map<string, ExternalBlock> {
  const index = new Map<string, ExternalBlock>();
  for (const block of stored) {
    // A mix-up here would let one calendar release another's nights.
    if (block.sourceId !== sourceId) {
      throw new Error("planSync was given a stored block that belongs to another source");
    }
    if (index.has(block.key)) throw new Error("planSync was given two stored blocks with one key");
    index.set(block.key, block);
  }
  return index;
}

function sameBlock(a: ExternalBlock | null, b: ExternalBlock | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    rangesKey(a.ranges) === rangesKey(b.ranges) && samePending(a.pendingRelease, b.pendingRelease)
  );
}

function samePending(a: PendingRelease | null, b: PendingRelease | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.reason === b.reason &&
    a.since === b.since &&
    a.wholeFeedVanished === b.wholeFeedVanished &&
    rangesKey(a.ranges) === rangesKey(b.ranges)
  );
}
