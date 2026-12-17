/** Calendar structure to the nights a feed says are taken. */

import {
  addDays,
  type CalendarDate,
  compareText,
  type DateRange,
  mergeRanges,
  parseCalendarDate,
  rangesKey,
} from "../dates.js";
import { type FeedIssue, type IssueCode, issue } from "../issues.js";
import { instantOf, isTimeZone, type WallTime, wallTimeAsUtc, wallTimeAt } from "../time-zone.js";
import {
  parseCalendarText,
  type RawCalendar,
  type RawComponent,
  type RawProperty,
} from "./parse.js";
import { parseOwnUid } from "./write.js";

export interface ReadOptions {
  /** The property's IANA time zone, such as "America/New_York". Decides which night a time falls on. */
  readonly propertyTimeZone: string;
  /**
   * Events marked free (`TRANSP:TRANSPARENT`). Blocked by default: some calendar
   * apps mark all-day entries free unless told otherwise, and a night blocked by
   * mistake is easier to notice than one left open by mistake.
   */
  readonly freeEvents?: "block" | "ignore";
  /**
   * The `calendarId` of every calendar you publish for this property. Events a
   * site copied from them are skipped: you already hold those nights, and
   * importing them again would keep them blocked after the real stay is gone.
   */
  readonly ownCalendarIds?: readonly string[];
  /** Longest file accepted, in characters. Default 2,000,000. */
  readonly maxLength?: number;
}

/** Nights one external event says are taken. It says nothing about who, or whether it is a booking. */
export interface Claim {
  /** Identifies the event within its source across repeated reads. */
  readonly key: string;
  /** Almost always one range. More only when events share a UID. */
  readonly ranges: readonly DateRange[];
}

/** An event that is in the feed but says its nights are not taken. */
export interface Withdrawal {
  readonly key: string;
  readonly reason: "cancelled" | "marked-free";
}

export type FeedReading =
  | {
      /** `incomplete` means some of the feed was not understood, so absence from it proves nothing. */
      readonly status: "complete" | "incomplete";
      readonly claims: readonly Claim[];
      readonly withdrawals: readonly Withdrawal[];
      readonly issues: readonly FeedIssue[];
    }
  | { readonly status: "rejected"; readonly issues: readonly FeedIssue[] };

const DEFAULT_MAX_LENGTH = 2_000_000;

/** Read a feed. Never throws because of the feed's content, only for an invalid option. */
export function readFeed(text: string, options: ReadOptions): FeedReading {
  if (!isTimeZone(options.propertyTimeZone)) {
    throw new RangeError("propertyTimeZone must be an IANA time zone such as America/New_York");
  }
  const parsed = parseCalendarText(text, options.maxLength ?? DEFAULT_MAX_LENGTH);
  if (!parsed.ok) return { status: "rejected", issues: [parsed.issue] };

  const issues: FeedIssue[] = [];
  for (const calendar of parsed.calendars) issues.push(...calendarIssues(calendar));
  if (issues.some((found) => found.severity === "fatal")) return { status: "rejected", issues };

  const claims = new Map<string, DateRange[]>();
  const withdrawals = new Map<string, Withdrawal["reason"]>();
  let position = 0;
  let understood = 0;

  for (const calendar of parsed.calendars) {
    for (const component of calendar.components) {
      if (component.name !== "vevent") {
        const found = componentIssue(component.name);
        if (found) issues.push(found);
        continue;
      }
      position += 1;
      const event = readEvent(component, calendar, options, position);
      issues.push(...event.issues);
      if (event.understood) understood += 1;
      if (event.withdrawn) withdrawals.set(event.key, event.withdrawn);
      if (!event.range) continue;

      const known = claims.get(event.key);
      if (known && rangesKey(known) !== rangesKey([event.range])) {
        issues.push(
          issue(
            "duplicate-uid",
            "Events share a UID but not their dates. All their nights are kept.",
            {
              event: position,
              uid: event.uid,
              starts: event.range.start,
              ends: event.range.end,
            },
          ),
        );
      }
      claims.set(event.key, mergeRanges([...(known ?? []), event.range]));
    }
  }

  const complete = !issues.some((found) => found.severity === "incomplete");
  if (!complete && understood === 0) {
    issues.push(issue("nothing-understood", "Not one event in the file could be used."));
    return { status: "rejected", issues };
  }

  return {
    status: complete ? "complete" : "incomplete",
    claims: [...claims]
      .map(([key, ranges]) => ({ key, ranges }))
      .sort((a, b) => compareText(a.key, b.key)),
    // An event both claimed and withdrawn under one UID stays claimed.
    withdrawals: [...withdrawals]
      .filter(([key]) => !claims.has(key))
      .map(([key, reason]) => ({ key, reason }))
      .sort((a, b) => compareText(a.key, b.key)),
    issues,
  };
}

function calendarIssues(calendar: RawCalendar): FeedIssue[] {
  const value = (name: string) => {
    const found = textOf(calendar.properties.find((property) => property.name === name));
    return found?.trim().toUpperCase();
  };
  const issues: FeedIssue[] = [];
  const version = value("version");
  if (version === undefined) {
    issues.push(
      issue("missing-version", "The calendar does not say which format version it uses."),
    );
  } else if (version !== "2.0") {
    issues.push(issue("unsupported-version", "Only iCalendar version 2.0 is supported."));
  }
  if ((value("calscale") ?? "GREGORIAN") !== "GREGORIAN") {
    issues.push(issue("unsupported-calendar-system", "Only Gregorian dates are supported."));
  }
  // Other methods describe a change to someone's calendar, not its whole content.
  if ((value("method") ?? "PUBLISH") !== "PUBLISH") {
    issues.push(
      issue("unsupported-method", "The file is a calendar message, not a published feed."),
    );
  }
  return issues;
}

function componentIssue(name: string): FeedIssue | null {
  // Tasks and journal entries never take up time (RFC 5545, 3.6.2 and 3.6.3).
  if (["vtimezone", "vtodo", "vjournal"].includes(name)) return null;
  return issue(
    "unsupported-component",
    name === "vfreebusy" || name === "vavailability"
      ? `The feed uses ${name.toUpperCase()}, which can mark time as taken and is not supported.`
      : "The feed has a section of an unknown kind.",
  );
}

interface EventResult {
  readonly key: string;
  readonly uid: string | null;
  readonly range: DateRange | null;
  readonly withdrawn: Withdrawal["reason"] | null;
  readonly issues: readonly FeedIssue[];
  /** False if the event told us nothing we can act on. */
  readonly understood: boolean;
}

// The others that matter are checked in parse.ts: repeated, they spoil the whole file.
const AT_MOST_ONCE = ["status", "transp", "recurrence-id"];

function readEvent(
  event: RawComponent,
  calendar: RawCalendar,
  options: ReadOptions,
  position: number,
): EventResult {
  const found: Omit<FeedIssue, "event" | "uid" | "starts" | "ends">[] = [];
  const get = (name: string) => event.properties.find((property) => property.name === name);
  const uid = textOf(get("uid"))?.trim() || null;
  const note = (code: IssueCode, message: string) => found.push(issue(code, message));
  const dates: EventDates = {};
  const result = (
    key: string,
    range: DateRange | null,
    withdrawn: Withdrawal["reason"] | null,
    understood: boolean,
  ): EventResult => ({
    key,
    uid,
    range,
    withdrawn,
    understood,
    issues: found.map((one) => ({ ...one, event: position, ...(uid ? { uid } : {}), ...dates })),
  });

  const repeated = AT_MOST_ONCE.find(
    (name) => event.properties.filter((property) => property.name === name).length > 1,
  );
  if (repeated) {
    note("repeated-property", `The event has more than one ${repeated.toUpperCase()}.`);
  }

  const recurs = ["rrule", "rdate", "exdate", "exrule", "recurrence-id"].some(get);
  if (recurs && !repeated) {
    note(
      "unsupported-recurrence",
      "Repeating events are not supported. Only this entry's own dates are used.",
    );
  }

  const range = readRange(
    get("dtstart"),
    get("dtend"),
    get("duration"),
    calendar,
    options,
    // With that problem the dates only say where it is.
    repeated ? () => {} : note,
    dates,
  );
  if (!range || repeated) return result("", null, null, false);

  if (!uid) {
    note("missing-uid", "The event has no UID, so it is recognised by its dates.");
  }
  // The prefix keeps a UID that looks like dates from matching the fallback.
  const key = uid ? `uid:${uid}` : `dates:${range.start}/${range.end}`;

  const own = uid ? parseOwnUid(uid) : null;
  // If the dates were changed on the way it is no longer our event.
  if (
    own &&
    !recurs &&
    options.ownCalendarIds?.includes(own.calendarId) &&
    rangesKey([own.range]) === rangesKey([range])
  ) {
    note("own-event-skipped", "The event is a copy of one from your own calendar.");
    return result(key, null, null, true);
  }

  const status = textOf(get("status"))?.trim().toUpperCase();
  if (status === "CANCELLED") {
    // One cancelled date of a series says nothing about the rest of it.
    return result(key, null, recurs ? null : "cancelled", !recurs);
  }
  if (status !== undefined && status !== "CONFIRMED" && status !== "TENTATIVE") {
    note("unknown-status", "The event has an unknown STATUS. Its nights are kept.");
  }
  if (textOf(get("transp"))?.trim().toUpperCase() === "TRANSPARENT") {
    if (options.freeEvents === "ignore") {
      note("free-event-ignored", "The event is marked free, so its nights are not blocked.");
      return result(key, null, recurs ? null : "marked-free", !recurs);
    }
    note("free-event-blocked", "The event is marked free, but its nights are blocked to be safe.");
  }
  return result(key, range, null, true);
}

/** A property's date or time, placed on the property's own calendar. */
interface Moment {
  readonly day: CalendarDate;
  /** Null for a plain date. */
  readonly instant: number | null;
  /** For adding a duration: the wall time, and how to turn one back into an instant. */
  readonly wall: WallTime;
  readonly toInstant: (time: WallTime) => number;
}

/** Filled in while an event is read, so that a problem can say where it is. */
type EventDates = { -readonly [K in "starts" | "ends"]?: CalendarDate };

type Note = (code: IssueCode, message: string) => void;

function readRange(
  dtstart: RawProperty | undefined,
  dtend: RawProperty | undefined,
  duration: RawProperty | undefined,
  calendar: RawCalendar,
  options: ReadOptions,
  note: Note,
  dates: EventDates,
): DateRange | null {
  if (!dtstart) {
    note("missing-start", "The event has no start date.");
    return null;
  }
  const start = readMoment(dtstart, calendar, options.propertyTimeZone);
  if (typeof start === "string") {
    note(start, describe(start, "start"));
    return null;
  }
  dates.starts = start.day;
  if (dtend && duration) {
    note("end-and-duration", "The event has both an end and a duration, which is not allowed.");
    return null;
  }

  let end: Pick<Moment, "day" | "instant">;
  if (dtend) {
    const read = readMoment(dtend, calendar, options.propertyTimeZone);
    if (typeof read === "string") {
      const code = read === "invalid-start" ? "invalid-end" : read;
      note(code, describe(code, "end"));
      return null;
    }
    if ((read.instant === null) !== (start.instant === null)) {
      note(
        "mixed-date-and-time",
        "The event starts with a date and ends with a time, or the reverse.",
      );
    }
    end = read;
  } else if (duration) {
    const read = addDuration(start, duration, options.propertyTimeZone);
    if (!read) {
      note("invalid-duration", "The event's duration could not be read.");
      return null;
    }
    end = read;
  } else if (start.instant === null) {
    // RFC 5545, 3.6.1: a date with no end lasts that one day.
    end = { day: addDays(start.day, 1), instant: null };
  } else {
    end = start;
  }

  dates.ends = end.day;

  const backwards =
    start.instant !== null && end.instant !== null
      ? end.instant < start.instant
      : end.day < start.day;
  if (backwards) {
    note("end-before-start", "The event ends before it starts.");
    return null;
  }
  if (end.day <= start.day) {
    note(
      "no-night-covered",
      "The event covers no night, so the night of its start date is blocked.",
    );
    return { start: start.day, end: addDays(start.day, 1) };
  }
  return { start: start.day, end: end.day };
}

function describe(code: IssueCode, which: "start" | "end"): string {
  return code === "unknown-time-zone"
    ? `The event's ${which} uses a time zone that could not be identified.`
    : `The event's ${which} is not a real date.`;
}

function readMoment(
  property: RawProperty,
  calendar: RawCalendar,
  propertyTimeZone: string,
): Moment | "invalid-start" | "unknown-time-zone" {
  const value = property.values.length === 1 ? property.values[0] : undefined;
  if (typeof value !== "string") return "invalid-start";

  if (property.type === "date") {
    const day = parseCalendarDate(value);
    // A date is a date wherever you are: no zone can move it.
    return day
      ? { day, instant: null, wall: { day, secondsOfDay: 0 }, toInstant: wallTimeAsUtc }
      : "invalid-start";
  }
  const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d|60)(Z?)$/.exec(value);
  const day = match?.[1] ? parseCalendarDate(match[1]) : null;
  if (property.type !== "date-time" || !match || !day) return "invalid-start";

  const wall: WallTime = {
    day,
    secondsOfDay: Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4]),
  };
  const toInstant = match[5]
    ? wallTimeAsUtc
    : zoneConverter(property.tzid, calendar, propertyTimeZone);
  if (!toInstant) return "unknown-time-zone";
  const instant = toInstant(wall);
  return { day: wallTimeAt(instant, propertyTimeZone).day, instant, wall, toInstant };
}

function zoneConverter(
  tzid: string | null,
  calendar: RawCalendar,
  propertyTimeZone: string,
): ((time: WallTime) => number) | null {
  // No zone at all means "local time wherever this is": the property's.
  if (tzid === null) return (time) => instantOf(time, propertyTimeZone);
  if (isTimeZone(tzid)) return (time) => instantOf(time, tzid);
  // Outlook and others use their own names and define them in the file.
  return calendar.timeZones.get(tzid) ?? null;
}

function addDuration(
  start: Moment,
  duration: RawProperty,
  propertyTimeZone: string,
): Pick<Moment, "day" | "instant"> | null {
  const value = duration.values.length === 1 ? duration.values[0] : undefined;
  const match =
    typeof value === "string"
      ? /^\+?P(?:(\d{1,4})W)?(?:(\d{1,5})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,7})M)?(?:(\d{1,8})S)?)?$/.exec(
          value,
        )
      : null;
  if (!match || match.slice(1).every((part) => part === undefined)) return null;
  const [weeks, days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  const wholeDays = (weeks ?? 0) * 7 + (days ?? 0);
  const rest = (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
  const movedDay = parseCalendarDate(addDays(start.wall.day, wholeDays));
  if (!movedDay) return null;

  if (start.instant === null) return rest === 0 ? { day: movedDay, instant: null } : null;
  // RFC 5545, 3.3.6: days follow the calendar, hours follow the clock. Across a
  // daylight saving change, "one day" and "24 hours" end at different times.
  const instant = start.toInstant({ ...start.wall, day: movedDay }) + rest * 1000;
  return { day: wallTimeAt(instant, propertyTimeZone).day, instant };
}

function textOf(property: RawProperty | undefined): string | undefined {
  const value = property?.values[0];
  return typeof value === "string" ? value : undefined;
}
