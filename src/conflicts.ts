/** Finds nights claimed more than once at a property. Reports only: choosing who is right is not its job. */

import {
  addDays,
  type CalendarDate,
  compareText,
  type DateRange,
  intersectRanges,
  mergeRanges,
  rangesFrom,
  rangesKey,
} from "./dates.js";
import type { ExternalBlock } from "./plan.js";

/** Something that takes up nights: an external block, or the host's own stay or manual block. */
export interface Occupancy {
  /** Unique among the occupancies passed in. */
  readonly id: string;
  readonly propertyId: string;
  /** The calendar source, or null for something recorded in the host application. */
  readonly sourceId: string | null;
  readonly ranges: readonly DateRange[];
  /** Probably a copy of nights we sent to its site. Default false. */
  readonly suspectedEcho?: boolean;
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
  /** At least one side is marked as a copy of nights we sent out. Still worth a look: marks can be wrong. */
  readonly likelyCopy: boolean;
}

export function occupancyOf(block: ExternalBlock, propertyId: string): Occupancy {
  return {
    id: JSON.stringify([block.sourceId, block.key]),
    propertyId,
    sourceId: block.sourceId,
    ranges: block.ranges,
    suspectedEcho: block.echo !== null,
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
        likelyCopy: (a.suspectedEcho ?? false) || (b.suspectedEcho ?? false),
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

export interface OutboundOptions {
  readonly propertyId: string;
  /** The source that will import the calendar, or null for one that is not a source. */
  readonly destination: string | null;
  /** Today at the property. Stays that are over are left out. */
  readonly today: CalendarDate;
}

/**
 * The nights to publish for one site. Give each site its own calendar:
 *
 * - without its own blocks, or a stay cancelled there would be kept alive by us;
 * - without suspected copies, or two sites would keep each other's alive.
 */
export function outboundRanges(
  occupancies: readonly Occupancy[],
  { propertyId, destination, today }: OutboundOptions,
): DateRange[] {
  return mergeRanges(
    occupancies
      .filter((o) => o.propertyId === propertyId && !o.suspectedEcho)
      .filter((o) => o.sourceId === null || o.sourceId !== destination)
      .flatMap((o) => o.ranges),
    // Whole ranges, not cut at today: a cut one would get a new event ID every day.
  ).filter((range) => range.end > today);
}

export interface ReportedConflict extends Conflict {
  /** One sentence for a person. Names no guest, since none is known here. */
  readonly text: string;
}

export interface ReportOptions {
  /** Today at the property. Earlier nights are left out. */
  readonly today: CalendarDate;
  /** What to call a source. Null means the host's own calendar. */
  readonly nameOf: (sourceId: string | null) => string;
}

/** Conflicts that can still be acted on: real clashes first, then likely copies, each by date. */
export function reportConflicts(
  occupancies: readonly Occupancy[],
  { today, nameOf }: ReportOptions,
): ReportedConflict[] {
  return findConflicts(occupancies)
    .map((conflict) => ({ ...conflict, nights: rangesFrom(conflict.nights, today) }))
    .filter((conflict) => conflict.nights.length > 0)
    .sort(
      (x, y) =>
        Number(x.likelyCopy) - Number(y.likelyCopy) ||
        compareText(x.nights[0]?.start ?? "", y.nights[0]?.start ?? ""),
    )
    .map((conflict) => {
      const [a, b] = [nameOf(conflict.a.sourceId), nameOf(conflict.b.sourceId)];
      const who = a === b ? `Two entries from ${a}` : `${a} and ${b}`;
      const when = conflict.nights.map(describeNights).join(", and ");
      const hint = conflict.likelyCopy
        ? " Probably one stay seen twice, because a site copied your calendar."
        : conflict.sameNights
          ? " The dates are identical, so check whether it is one stay seen twice."
          : "";
      return { ...conflict, text: `${who} both hold ${when}.${hint}` };
    });
}

function describeNights({ start, end }: DateRange): string {
  const last = addDays(end, -1);
  return start === last ? `the night of ${start}` : `the nights of ${start} to ${last}`;
}
