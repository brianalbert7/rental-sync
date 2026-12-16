/**
 * Calendar days and half-open ranges of nights.
 *
 * A day is a "YYYY-MM-DD" string, not a `Date`. A `Date` is an instant, and
 * reading an instant as a day depends on a time zone: that is how stays move
 * by one day. Strings of this shape also sort correctly as plain text.
 */

declare const calendarDate: unique symbol;

/** A real calendar day, "YYYY-MM-DD". Create one with `toCalendarDate`. */
export type CalendarDate = string & { readonly [calendarDate]: true };

/**
 * Nights from `start` up to but not including `end`: check-in day to check-out
 * day. A guest may arrive on the day another leaves, so [1st, 3rd) and
 * [3rd, 5th) do not overlap.
 */
export interface DateRange {
  readonly start: CalendarDate;
  readonly end: CalendarDate;
}

const DAY_MS = 86_400_000;

/** The day, or null if it is not a real one (such as 2027-02-31) or is outside 1900 to 2199. */
export function parseCalendarDate(value: string): CalendarDate | null {
  if (!/^(19|20|21)\d\d-\d\d-\d\d$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  // Some engines roll 31 February into March instead of refusing it.
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== value) return null;
  return value as CalendarDate;
}

/** Like `parseCalendarDate`, but throws. For values your own code supplies. */
export function toCalendarDate(value: string): CalendarDate {
  const day = parseCalendarDate(value);
  if (!day) throw new RangeError("Expected a real calendar day written as YYYY-MM-DD");
  return day;
}

export function addDays(day: CalendarDate, count: number): CalendarDate {
  // UTC has no daylight saving, so every day in this arithmetic is 24 hours.
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS)
    .toISOString()
    .slice(0, 10) as CalendarDate;
}

/** Throws unless `end` is after `start`. */
export function dateRange(start: string, end: string): DateRange {
  const range = { start: toCalendarDate(start), end: toCalendarDate(end) };
  if (range.end <= range.start) throw new RangeError("A range must end after it starts");
  return range;
}

/** Every night in the range, for hosts that store one row per night. */
export function nightsOf(range: DateRange): CalendarDate[] {
  const nights: CalendarDate[] = [];
  for (let day = range.start; day < range.end; day = addDays(day, 1)) nights.push(day);
  return nights;
}

/** Sorted, with overlapping and touching ranges joined: one way to write each set of nights. */
export function mergeRanges(ranges: readonly DateRange[]): DateRange[] {
  const merged: DateRange[] = [];
  for (const range of [...ranges].sort((a, b) => compareText(a.start, b.start))) {
    const last = merged.at(-1);
    if (last && range.start <= last.end) {
      if (range.end > last.end) merged[merged.length - 1] = { start: last.start, end: range.end };
    } else {
      merged.push({ start: range.start, end: range.end });
    }
  }
  return merged;
}

/** The nights in `from` that are not in `remove`. */
export function subtractRanges(
  from: readonly DateRange[],
  remove: readonly DateRange[],
): DateRange[] {
  const holes = mergeRanges(remove);
  const left: DateRange[] = [];
  for (const range of mergeRanges(from)) {
    let start = range.start;
    for (const hole of holes) {
      if (hole.end <= start) continue;
      if (hole.start >= range.end) break;
      if (hole.start > start) left.push({ start, end: hole.start });
      start = hole.end;
      if (start >= range.end) break;
    }
    if (start < range.end) left.push({ start, end: range.end });
  }
  return left;
}

/** The nights in both. */
export function intersectRanges(a: readonly DateRange[], b: readonly DateRange[]): DateRange[] {
  return subtractRanges(a, subtractRanges(a, b));
}

/** Only the nights on or after `day`. */
export function rangesFrom(ranges: readonly DateRange[], day: CalendarDate): DateRange[] {
  return mergeRanges(ranges)
    .filter((range) => range.end > day)
    .map((range) => (range.start < day ? { start: day, end: range.end } : range));
}

/** Compares by character code, so order never depends on the machine's locale. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A stable text form, used to compare sets of nights. */
export function rangesKey(ranges: readonly DateRange[]): string {
  return mergeRanges(ranges)
    .map((range) => `${range.start}/${range.end}`)
    .join(",");
}
