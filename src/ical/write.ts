/** Nights to a calendar other sites can import. Dates only: nothing about guests, prices or reasons. */

import { type CalendarDate, type DateRange, mergeRanges, parseCalendarDate } from "../dates.js";

export interface WriteOptions {
  /**
   * Names this calendar inside its event IDs, which lets Rental Sync recognise
   * its own events if a site sends them back. 8 to 36 lower-case letters, digits
   * or hyphens, such as a random UUID. Everyone who imports the calendar can see
   * it, so it must not be the secret in the calendar's link, or a property's name.
   */
  readonly calendarId: string;
  readonly now: Date;
}

const CALENDAR_ID = /^[a-z0-9-]{8,36}$/;
const OWN_UID = /^(\d{4})(\d\d)(\d\d)-(\d{4})(\d\d)(\d\d)\.([a-z0-9-]{8,36})@rental-sync$/;

/**
 * Nights that touch are written as one event, so the calendar does not show how
 * many stays there are or where one ends and the next begins.
 *
 * An empty calendar tells every importer that all nights are free. If the
 * nights could not be read, send an HTTP error instead of calling this.
 */
export function writeCalendar(ranges: readonly DateRange[], options: WriteOptions): string {
  const { calendarId, now } = options;
  if (!CALENDAR_ID.test(calendarId)) {
    throw new RangeError("calendarId must be 8 to 36 lower-case letters, digits or hyphens");
  }
  const stamp = `${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
  const events = mergeRanges(ranges).flatMap((range) => {
    const [start, end] = [compact(range.start), compact(range.end)];
    return [
      "BEGIN:VEVENT",
      // Made from the dates, so it is the same each time and says nothing new.
      `UID:${start}-${end}.${calendarId}@rental-sync`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${end}`,
      "SUMMARY:Not available",
      "TRANSP:OPAQUE",
      "END:VEVENT",
    ];
  });
  // Every line is plain ASCII and under 75 characters, so none needs folding.
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Rental Sync//Availability//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    ...events,
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** What an event ID says, if `writeCalendar` made it. */
export function parseOwnUid(uid: string): { calendarId: string; range: DateRange } | null {
  const match = OWN_UID.exec(uid);
  if (!match) return null;
  const start = parseCalendarDate(match.slice(1, 4).join("-"));
  const end = parseCalendarDate(match.slice(4, 7).join("-"));
  const calendarId = match[7];
  return start && end && calendarId ? { calendarId, range: { start, end } } : null;
}

function compact(day: CalendarDate): string {
  return day.replaceAll("-", "");
}
