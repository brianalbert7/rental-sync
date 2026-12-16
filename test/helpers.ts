import { readFileSync } from "node:fs";
import type { DateRange, FeedReading, ReadOptions } from "../src/index.js";
import { readFeed } from "../src/index.js";

export const NEW_YORK: ReadOptions = { propertyTimeZone: "America/New_York" };

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
}

/** A calendar file around some content lines. */
export function calendar(...lines: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Test//EN",
    ...lines,
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

export function event(...lines: string[]): string {
  return ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
}

/** An all-day event, dates written as YYYY-MM-DD. */
export function stay(uid: string, start: string, end: string, ...more: string[]): string {
  const compact = (day: string) => day.replaceAll("-", "");
  return event(
    `UID:${uid}`,
    `DTSTART;VALUE=DATE:${compact(start)}`,
    `DTEND;VALUE=DATE:${compact(end)}`,
    ...more,
  );
}

export type Usable = Exclude<FeedReading, { status: "rejected" }>;

export function read(text: string, options: ReadOptions = NEW_YORK): Usable {
  const reading = readFeed(text, options);
  if (reading.status === "rejected") {
    throw new Error(`Rejected: ${reading.issues.map((found) => found.code).join(", ")}`);
  }
  return reading;
}

export function codes(reading: FeedReading): string[] {
  return reading.issues.map((found) => found.code);
}

export function short(ranges: readonly DateRange[]): string[] {
  return ranges.map((range) => `${range.start}/${range.end}`);
}

/** The nights of a feed holding one event. */
export function nights(text: string, options?: ReadOptions): string[] {
  const reading = read(text, options);
  if (reading.claims.length !== 1)
    throw new Error(`Expected one claim, got ${reading.claims.length}`);
  return short(reading.claims[0]?.ranges ?? []);
}
