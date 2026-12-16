/** Finds nights claimed more than once at a property. Reports only: choosing who is right is not its job. */

import { compareText, type DateRange, intersectRanges, mergeRanges, rangesKey } from "./dates.js";
import type { ExternalBlock } from "./plan.js";

/** Something that takes up nights: an external block, or the host's own stay or manual block. */
export interface Occupancy {
  /** Unique among the occupancies passed in. */
  readonly id: string;
  readonly propertyId: string;
  /** The calendar source, or null for something recorded in the host application. */
  readonly sourceId: string | null;
  readonly ranges: readonly DateRange[];
}

export interface Conflict {
  readonly propertyId: string;
  readonly a: Occupancy;
  readonly b: Occupancy;
  readonly nights: readonly DateRange[];
  /**
   * Both cover exactly the same nights. Often one booking seen twice, because
   * platforms import each other's calendars. It is still reported: two guests
   * can also pick the same dates.
   */
  readonly sameNights: boolean;
}

export function occupancyOf(block: ExternalBlock, propertyId: string): Occupancy {
  return {
    id: JSON.stringify([block.sourceId, block.key]),
    propertyId,
    sourceId: block.sourceId,
    ranges: block.ranges,
  };
}

/** Every overlapping pair at the same property, in a stable order. */
export function findConflicts(occupancies: readonly Occupancy[]): Conflict[] {
  const spans = occupancies
    .flatMap((owner) => mergeRanges(owner.ranges).map((range) => ({ owner, range })))
    .sort(
      (x, y) =>
        compareText(x.owner.propertyId, y.owner.propertyId) ||
        compareText(x.range.start, y.range.start) ||
        compareText(x.owner.id, y.owner.id),
    );

  const found = new Map<string, Conflict>();
  let open: typeof spans = [];
  for (const span of spans) {
    // In start order, anything that ended by now cannot meet a later span either.
    open = open.filter(
      (other) =>
        other.owner.propertyId === span.owner.propertyId && other.range.end > span.range.start,
    );
    for (const { owner } of open) {
      if (owner === span.owner) continue;
      const [a, b] =
        compareText(owner.id, span.owner.id) <= 0 ? [owner, span.owner] : [span.owner, owner];
      const pair = JSON.stringify([a.propertyId, a.id, b.id]);
      if (found.has(pair)) continue;
      found.set(pair, {
        propertyId: a.propertyId,
        a,
        b,
        nights: intersectRanges(a.ranges, b.ranges),
        sameNights: rangesKey(a.ranges) === rangesKey(b.ranges),
      });
    }
    open.push(span);
  }
  return [...found.values()];
}

/**
 * The nights taken at one property by anything at all. A night released by one
 * source is available only if it is not in here.
 */
export function unavailableRanges(
  occupancies: readonly Occupancy[],
  propertyId: string,
): DateRange[] {
  return mergeRanges(
    occupancies.filter((o) => o.propertyId === propertyId).flatMap((o) => o.ranges),
  );
}
