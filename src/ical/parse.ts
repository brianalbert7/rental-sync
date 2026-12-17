/**
 * Text to calendar structure. The only file that knows about ical.js.
 *
 * ical.js handles the grammar (folding, parameters, escaping). Three things it
 * does are not safe enough here, so this file handles them:
 *
 * - It lets any END close any BEGIN, so a damaged file can parse.
 * - It passes impossible values through ("2027-02-31"). `read.ts` checks them.
 * - Its error messages quote the feed. They are dropped, never forwarded.
 */

import ICAL from "ical.js";
import { type FeedIssue, issue } from "../issues.js";
import { type WallTime, wallTimeAsUtc } from "../time-zone.js";

/** One property as written. `values` are the parser's text forms, not yet checked. */
export interface RawProperty {
  readonly name: string;
  readonly type: string;
  readonly tzid: string | null;
  readonly values: readonly unknown[];
}

export interface RawComponent {
  readonly name: string;
  readonly properties: readonly RawProperty[];
}

/** Turns a wall time into an instant using a time zone the file itself defines. */
export type FileTimeZone = (time: WallTime) => number;

export interface RawCalendar {
  readonly properties: readonly RawProperty[];
  readonly components: readonly RawComponent[];
  readonly timeZones: ReadonlyMap<string, FileTimeZone>;
}

export type ParseResult =
  | { readonly ok: true; readonly calendars: readonly RawCalendar[] }
  | { readonly ok: false; readonly issue: FeedIssue };

// The array form ical.js parses to (jCal, RFC 7265).
type JCalProperty = [name: string, params: Record<string, unknown>, type: string, ...unknown[]];
type JCalComponent = [name: string, properties: JCalProperty[], children: JCalComponent[]];

export function parseCalendarText(input: string, maxLength: number): ParseResult {
  if (input.length > maxLength) {
    return fail("too-large", `The file is longer than the ${maxLength} characters allowed.`);
  }
  const text = input.replace(/^﻿/, "");
  if (!text.trim()) return fail("empty-input", "The file is empty.");
  // Not \s: it also matches line breaks, and a file of blank lines would take hours.
  if (!/^[ \t]*BEGIN:VCALENDAR[ \t]*$/im.test(text)) {
    return fail("not-a-calendar", "The file is not an iCalendar file.");
  }
  if (!isNested(text)) {
    return fail("malformed", "The file is cut short or its sections do not match up.");
  }

  let parsed: unknown;
  try {
    parsed = ICAL.parse(text);
  } catch {
    return fail("malformed", "The file breaks the iCalendar format.");
  }

  // One calendar comes back as a component, several as a list of them.
  const roots = (
    typeof (parsed as unknown[])[0] === "string" ? [parsed] : parsed
  ) as JCalComponent[];
  if (roots.some((root) => root[0] !== "vcalendar")) {
    return fail("malformed", "The file has content outside its calendar.");
  }
  if (roots.some(([, , children]) => children.some(isTwoEvents))) {
    return fail(
      "malformed",
      "An event has two starts, ends or UIDs, as if two events had run together.",
    );
  }
  return { ok: true, calendars: roots.map(toRawCalendar) };
}

/**
 * Two events with the lines between them lost look like one event with two
 * starts, ends or UIDs. Others may have lost lines too, so none can be relied
 * on. One event written badly looks the same, and is refused with it.
 */
function isTwoEvents([name, properties]: JCalComponent): boolean {
  const names = properties.map(([found]) => found);
  return (
    name === "vevent" &&
    ["uid", "dtstart", "dtend", "duration"].some(
      (wanted) => names.indexOf(wanted) !== names.lastIndexOf(wanted),
    )
  );
}

/** RFC 5545, 3.6: these sit directly in a calendar. Inside another section they would go unseen. */
const TOP_LEVEL = new Set([
  "VEVENT",
  "VTODO",
  "VJOURNAL",
  "VFREEBUSY",
  "VTIMEZONE",
  "VAVAILABILITY",
]);

/** Every BEGIN is closed by its own END, and every section is where it belongs. */
function isNested(text: string): boolean {
  const open: string[] = [];
  for (const line of text
    .replace(/\r\n?/g, "\n")
    .replace(/\n[ \t]/g, "")
    .split("\n")) {
    if (!line.trim()) continue;
    const marker = /^(BEGIN|END):(.*)$/i.exec(line);
    const name = marker?.[2]?.trim().toUpperCase();
    if (marker?.[1]?.toUpperCase() === "BEGIN" && name) {
      if ((open.length === 0) !== (name === "VCALENDAR")) return false;
      if (TOP_LEVEL.has(name) && open.length !== 1) return false;
      open.push(name);
    } else if (marker) {
      if (open.pop() !== name) return false;
    } else if (open.length === 0) {
      return false;
    }
  }
  return open.length === 0;
}

function toRawCalendar([, properties, children]: JCalComponent): RawCalendar {
  const timeZones = new Map<string, FileTimeZone>();
  for (const child of children) {
    if (child[0] !== "vtimezone") continue;
    const tzid = child[1].find(([name]) => name === "tzid")?.[3];
    const convert = fileTimeZone(child);
    if (typeof tzid === "string" && convert) timeZones.set(tzid, convert);
  }
  return {
    properties: properties.map(toRawProperty),
    components: children.map(([name, own]) => ({ name, properties: own.map(toRawProperty) })),
    timeZones,
  };
}

function toRawProperty([name, params, type, ...values]: JCalProperty): RawProperty {
  return { name, type, tzid: typeof params.tzid === "string" ? params.tzid : null, values };
}

function fileTimeZone(definition: JCalComponent): FileTimeZone | null {
  // Without a STANDARD or DAYLIGHT section ical.js would quietly assume UTC.
  if (!definition[2].some(([name]) => name === "standard" || name === "daylight")) return null;
  try {
    const zone = new ICAL.Timezone(new ICAL.Component(definition));
    const convert: FileTimeZone = (time) => {
      const asUtc = wallTimeAsUtc(time);
      const wall = ICAL.Time.fromJSDate(new Date(asUtc), true);
      wall.zone = zone;
      return asUtc - zone.utcOffset(wall) * 1000;
    };
    // Make a broken definition fail here, not halfway through the events.
    return Number.isFinite(convert({ day: "2027-01-01", secondsOfDay: 0 } as WallTime))
      ? convert
      : null;
  } catch {
    return null;
  }
}

function fail(code: Parameters<typeof issue>[0], message: string): ParseResult {
  return { ok: false, issue: issue(code, message) };
}
