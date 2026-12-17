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

/**
 * Marks a block that is probably a copy of nights we sent to that site
 * ourselves. It still blocks its nights, but is not sent on to other sites, or
 * two sites could keep a cancelled stay alive between them for ever.
 */
export interface EchoMark {
  /** When our calendar stopped containing the nights. Null while it still does. */
  readonly unsentSince: string | null;
}

/** Nights blocked because of one event of one source. What a host stores. */
export interface ExternalBlock {
  readonly sourceId: string;
  /** Unique within the source. */
  readonly key: string;
  /** Everything blocked, including nights waiting to be released. */
  readonly ranges: readonly DateRange[];
  readonly pendingRelease: PendingRelease | null;
  /** Null for a block of the site's own, and always when `sent` is not used. */
  readonly echo: EchoMark | null;
}

/**
 * Nights this source no longer claims. Approving them removes this source's
 * block only: another source or the owner may still need the same nights.
 */
export interface ReleaseProposal extends PendingRelease {
  /**
   * Names the block, the reason, the exact nights and since when they wait. Any
   * change gives a new id, so approve only ids from a sync that was saved.
   */
  readonly id: string;
  readonly sourceId: string;
  readonly key: string;
  /** The block was probably only a copy of nights we had sent to the site. */
  readonly suspectedEcho: boolean;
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
  readonly echoes?: EchoOptions;
}

/**
 * For a site that puts the events it imports from you into its own calendar
 * under new IDs. Leave it out for sites that do not.
 */
export interface EchoOptions {
  /** The nights in the calendar you publish for this source: see `outboundRanges`. */
  readonly sent: readonly DateRange[];
  /**
   * How long a site may keep showing nights after you stop sending them. If it
   * still does after that, they are its own. Default 6 hours.
   */
  readonly graceMs?: number;
  /**
   * What a person decided about a block: the site's own booking, or a copy of
   * ours. Like an approval, pass it for one sync only. A "copy" the site still
   * shows after `graceMs` counts as its own again.
   */
  readonly verdict?: (key: string) => "own" | "copy" | undefined;
}

const DEFAULT_GRACE_MS = 6 * 60 * 60 * 1000;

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

  const alreadyHeld = heldByAbsentEvents([...stored.values()].filter((b) => !claims.has(b.key)));

  const changes: BlockChange[] = [];
  const awaitingApproval: ReleaseProposal[] = [];

  for (const key of [...new Set([...stored.keys(), ...claims.keys()])].sort(compareText)) {
    const before = stored.get(key) ?? null;
    const claim = claims.get(key) ?? [];
    const held = before?.ranges ?? [];
    let ranges = mergeRanges([...held, ...claim]);
    const unclaimed = rangesFrom(subtractRanges(held, claim), today);
    const echo = markEcho(input, key, before, rangesFrom(claim, today));
    // Absence from such a feed proves nothing, so old events stay. If the site
    // gives its events new IDs at every read, each read would add them all
    // again. The next complete read sorts out which event has the nights.
    if (!complete && before === null && alreadyHeld(claim, echo)) continue;
    let pendingRelease =
      unclaimed.length > 0 ? withoutNights(before?.pendingRelease ?? null, claim) : null;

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
          id: JSON.stringify([
            sourceId,
            key,
            reason,
            rangesKey(opening),
            // A release that was withdrawn and came back is a new question.
            pendingRelease.since,
            pendingRelease.wholeFeedVanished,
          ]),
          sourceId,
          key,
          suspectedEcho: echo !== null,
        };
        if (approve(proposal)) {
          ranges = subtractRanges(ranges, opening);
          pendingRelease = null;
        } else {
          awaitingApproval.push(proposal);
        }
      }
    }

    const after = ranges.length > 0 ? { sourceId, key, ranges, pendingRelease, echo } : null;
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

/**
 * Whether stored events that this read did not show already do everything a new
 * event would. Blocking its nights is not enough:
 *
 * - The echo mark must be the same. A copy is not published to other sites, so it
 *   cannot stand in for a booking of the site's own. And the mark of a copy
 *   carries the start of its grace period, which would otherwise be lost.
 * - Nights waiting for a release may be opened by an approval given before the
 *   new event was seen, so they do not count.
 */
function heldByAbsentEvents(absent: readonly ExternalBlock[]) {
  const nightsFor = new Map<string, DateRange[]>();
  return (claim: readonly DateRange[], echo: EchoMark | null): boolean => {
    const mark = JSON.stringify(echo);
    let nights = nightsFor.get(mark);
    if (!nights) {
      nights = mergeRanges(
        absent
          .filter((block) => JSON.stringify(block.echo) === mark)
          .flatMap((block) => subtractRanges(block.ranges, block.pendingRelease?.ranges ?? [])),
      );
      nightsFor.set(mark, nights);
    }
    return subtractRanges(claim, nights).length === 0;
  };
}

/** Nights that are claimed again no longer wait. If they vanish once more, that is a new question. */
function withoutNights(
  pending: PendingRelease | null,
  claim: readonly DateRange[],
): PendingRelease | null {
  if (pending === null || intersectRanges(pending.ranges, claim).length === 0) return pending;
  const ranges = subtractRanges(pending.ranges, claim);
  return ranges.length > 0 ? { ...pending, ranges } : null;
}

/** Keep the first date of a release that is still the same one, so a host can see how long it has waited. */
function continuePending(known: PendingRelease | null, found: PendingRelease): PendingRelease {
  const same =
    known !== null &&
    known.reason === found.reason &&
    // A warning that comes later must be seen. One already given stays.
    (known.wholeFeedVanished || !found.wholeFeedVanished) &&
    // Fewer nights is normal: they pass, day by day.
    subtractRanges(found.ranges, known.ranges).length === 0;
  return same ? known : found;
}

function markEcho(
  input: PlanInput,
  key: string,
  before: ExternalBlock | null,
  claim: readonly DateRange[],
): EchoMark | null {
  const { echoes, now } = input;
  const known = before?.echo ?? null;
  if (!echoes) return known;
  const verdict = echoes.verdict?.(key);
  // Also for a block this read did not show: it may hold nights for a renamed event.
  if (verdict === "own") return null;
  if (claim.length === 0) return known;
  if (verdict === "copy") return known ?? { unsentSince: now.toISOString() };
  const within = (nights: readonly DateRange[]) => subtractRanges(claim, nights).length === 0;

  let copied: readonly DateRange[];
  let unsentSince: string;
  if (before === null) {
    if (within(echoes.sent)) return { unsentSince: null };
    // A known copy under yet another new ID is still a copy, and keeps its age.
    const copies = input.stored.filter((block) => block.echo !== null);
    const ages = copies.flatMap((block) => block.echo?.unsentSince ?? []).sort(compareText);
    copied = copies.flatMap((block) => block.ranges);
    unsentSince = ages[0] ?? now.toISOString();
  } else {
    // A block that was here before we sent its nights is the original.
    if (known === null) return null;
    if (within(echoes.sent)) return { unsentSince: null };
    copied = before.ranges;
    unsentSince = known.unsentSince ?? now.toISOString();
  }
  // It has nights we never sent.
  if (!within([...echoes.sent, ...copied])) return null;
  const waited = now.getTime() - Date.parse(unsentSince);
  return waited >= (echoes.graceMs ?? DEFAULT_GRACE_MS) ? null : { unsentSince };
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
    rangesKey(a.ranges) === rangesKey(b.ranges) &&
    samePending(a.pendingRelease, b.pendingRelease) &&
    (a.echo === null) === (b.echo === null) &&
    a.echo?.unsentSince === b.echo?.unsentSince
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
