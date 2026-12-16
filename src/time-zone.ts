/** Conversions between instants and a named zone's wall clock, using the platform's tz data. */

import type { CalendarDate } from "./dates.js";

/** A clock reading with no zone attached. */
export interface WallTime {
  readonly day: CalendarDate;
  readonly secondsOfDay: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    // Throws RangeError for a zone this platform does not know.
    found = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, found);
  }
  return found;
}

export function isTimeZone(name: string): boolean {
  // Names only. "+05:00" is also accepted by Intl, but is not a TZID.
  if (!/^[A-Za-z]/.test(name)) return false;
  try {
    formatter(name);
    return true;
  } catch {
    return false;
  }
}

/** The zone's wall clock at an instant. */
export function wallTimeAt(instant: number, timeZone: string): WallTime {
  const part: Record<string, string> = {};
  for (const { type, value } of formatter(timeZone).formatToParts(instant)) part[type] = value;
  return {
    day: `${part.year}-${part.month}-${part.day}` as CalendarDate,
    secondsOfDay: Number(part.hour) * 3600 + Number(part.minute) * 60 + Number(part.second),
  };
}

/** The wall time read as if it were UTC, in milliseconds. */
export function wallTimeAsUtc(time: WallTime): number {
  return Date.parse(`${time.day}T00:00:00Z`) + time.secondsOfDay * 1000;
}

/**
 * The instant a zone's clock shows this time.
 *
 * The offset depends on the instant, and the instant on the offset, so this
 * guesses, then corrects the guess once. Twice a year the question has no
 * single answer: in spring an hour never happens and in autumn one happens
 * twice. The result is then within an hour of either reading.
 */
export function instantOf(time: WallTime, timeZone: string): number {
  const asUtc = wallTimeAsUtc(time);
  const offsetAt = (instant: number) => wallTimeAsUtc(wallTimeAt(instant, timeZone)) - instant;
  return asUtc - offsetAt(asUtc - offsetAt(asUtc));
}

/** Today at the property, which may not be today on the server. */
export function dayAt(instant: Date, timeZone: string): CalendarDate {
  return wallTimeAt(instant.getTime(), timeZone).day;
}
