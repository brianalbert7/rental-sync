/**
 * A made-up booking site, for tests only. It has bookings and blocks made by
 * hand, imports calendars, and publishes its own. What real sites do in several
 * of these cases is not known yet. Some of them are settings, see `Habits`.
 *
 * The others are assumptions. No test proves them for a real site:
 * - An owner can block nights that an import already closed, and that block
 *   stays when the import goes.
 * - Every booking and block is an event of its own. A real site may join
 *   entries next to each other.
 * - A block that is removed and made again has the ID the test gives it. A real
 *   site may give a new one, or the same one to another guest.
 * - It reads our calendar with our own reader, so it accepts whatever that
 *   accepts. A real site may refuse it.
 */

import { type DateRange, mergeRanges, readFeed, subtractRanges } from "../src/index.js";
import { calendar, event, NEW_YORK, stay } from "./helpers.js";

export interface Habits {
  /** Puts the events it imports into its own calendar too. */
  readonly passesOn: boolean;
  /** Gives every event a new ID each time its calendar is read. */
  readonly renames: boolean;
  /** What happens to imported nights when the import answers with an error. */
  readonly whenImportFails: "keeps" | "drops";
}

export const PLAIN: Habits = { passesOn: false, renames: false, whenImportFails: "keeps" };

/** Ways its own calendar can be wrong while it is still sent with status 200. */
export type BadText =
  "web-page" | "half-a-file" | "no-readable-dates" | "one-bad-event" | "empty-calendar";

/** The answer of a calendar's address: its text, or the status of an error. */
export type Answer = string | number;

export class Platform {
  readonly #bookings = new Map<string, DateRange>();
  readonly #handBlocks = new Map<string, DateRange>();
  readonly #imports = new Map<string, readonly DateRange[]>();
  #reads = 0;
  badText: BadText | null = null;

  constructor(
    readonly name: string,
    readonly habits: Habits = PLAIN,
  ) {}

  /** A guest tries to book. Like a real site, it sells only nights it has open. */
  book(id: string, range: DateRange): boolean {
    if (!this.isFree(range)) return false;
    this.#bookings.set(id, range);
    return true;
  }

  cancel(id: string): void {
    this.#bookings.delete(id);
  }

  /** The owner closes nights by hand. Allowed over nights that are already closed. */
  block(id: string, range: DateRange): void {
    this.#handBlocks.set(id, range);
  }

  unblock(id: string): void {
    this.#handBlocks.delete(id);
  }

  /** Reads a calendar it imports. Call it as late as the site would. */
  import(from: string, answer: Answer): void {
    if (typeof answer === "number") {
      if (this.habits.whenImportFails === "drops") this.#imports.delete(from);
      return;
    }
    const reading = readFeed(answer, NEW_YORK);
    if (reading.status === "rejected") return;
    this.#imports.set(from, mergeRanges(reading.claims.flatMap((claim) => claim.ranges)));
  }

  /** The owner removes the link to a calendar. */
  stopImporting(from: string): void {
    this.#imports.delete(from);
  }

  imported(from: string): readonly DateRange[] {
    return this.#imports.get(from) ?? [];
  }

  closed(): DateRange[] {
    return mergeRanges([
      ...this.#bookings.values(),
      ...this.#handBlocks.values(),
      ...[...this.#imports.values()].flat(),
    ]);
  }

  isFree(range: DateRange): boolean {
    return subtractRanges([range], this.closed()).some(
      (left) => left.start === range.start && left.end === range.end,
    );
  }

  /** Whether any of these nights could still be sold. */
  couldSell(range: DateRange): boolean {
    return subtractRanges([range], this.closed()).length > 0;
  }

  calendar(): string {
    this.#reads += 1;
    const suffix = this.habits.renames ? `-${this.#reads}` : "";
    const line = (id: string, range: DateRange) =>
      stay(`${id}${suffix}@${this.name}`, range.start, range.end);
    const events = [
      ...[...this.#bookings].map(([id, range]) => line(`booking-${id}`, range)),
      ...[...this.#handBlocks].map(([id, range]) => line(`block-${id}`, range)),
      ...(this.habits.passesOn
        ? [...this.#imports].flatMap(([from, ranges]) =>
            ranges.map((range) => line(`${from}-${range.start}-${range.end}`, range)),
          )
        : []),
    ];
    const unreadable = event("UID:unreadable", "DTSTART;VALUE=DATE:20270231");
    switch (this.badText) {
      case "web-page":
        return "<!doctype html><title>Sign in</title>";
      case "half-a-file": {
        const whole = calendar(...events, stay("last", "2030-01-01", "2030-01-02"));
        return whole.slice(0, whole.lastIndexOf("END:VEVENT"));
      }
      case "no-readable-dates":
        return calendar(unreadable);
      case "one-bad-event":
        return calendar(...events, unreadable);
      case "empty-calendar":
        return calendar();
      default:
        return calendar(...events);
    }
  }
}
