/**
 * A simulated booking platform, for testing calendar sync in both directions.
 * Everything in it is made up. It does what the real sites document doing:
 *
 * - It takes bookings, and refuses one for a night that is blocked, by its
 *   own booking or by a calendar it imports.
 * - It publishes its bookings as iCalendar. With `guestNames`, it writes the
 *   guest's name into each event's summary, as some sites do.
 * - It imports one calendar by link, when told to refresh: never on its own,
 *   so a test decides how late a site is. A download that fails, or a file it
 *   cannot read completely, leaves the last import in place, as sites keep
 *   the last calendar they read.
 * - It may put what it imports into its own published calendar: not at all,
 *   under the same event IDs, or under new IDs of its own. The last is the
 *   case that can keep a cancelled stay alive between two sites.
 *
 * It is pure: no network, no clock. A test moves it. The lab's booking site
 * does the same things for its listings, in its own code.
 */

import {
  addDays,
  type CalendarDate,
  type DateRange,
  mergeRanges,
  readFeed,
  subtractRanges,
  toCalendarDate,
} from "rental-sync";

/** What a site does with the nights it imports, in the calendar it publishes. */
export type ReExport = "none" | "same-uid" | "new-uid";

export interface PlatformOptions {
  /** Short, lower case: it becomes part of event IDs, such as `stay-1@<name>.example`. */
  readonly name: string;
  readonly reExport?: ReExport;
  /** Writes the guest's name into each summary. Default false: "Reserved". */
  readonly guestNames?: boolean;
}

export interface Booking {
  readonly uid: string;
  readonly range: DateRange;
  /** Made up. */
  readonly guest: string;
}

export type BookResult =
  | { readonly ok: true; readonly uid: string }
  | { readonly ok: false; readonly reason: "blocked" | "invalid" };

/** What a refresh got: a status, and the body if it was 200. */
export interface Download {
  readonly status: number;
  readonly body?: string;
}

export type ImportResult =
  | { readonly kind: "imported"; readonly events: number }
  /** The download failed, or the file was not completely understood: the last import stays. */
  | { readonly kind: "kept"; readonly why: "status" | "unreadable" | "incomplete" };

export class Platform {
  readonly name: string;
  readonly reExport: ReExport;
  readonly guestNames: boolean;
  #bookings: Booking[] = [];
  /** The last import that worked: each event's UID and nights. */
  #imported: { readonly uid: string; readonly range: DateRange }[] = [];
  #counter = 0;
  /** Every refresh, in order, for tests and the lab's status page. */
  readonly refreshes: ImportResult[] = [];

  constructor(options: PlatformOptions) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(options.name)) throw new RangeError("bad platform name");
    this.name = options.name;
    this.reExport = options.reExport ?? "none";
    this.guestNames = options.guestNames ?? false;
  }

  get bookings(): readonly Booking[] {
    return this.#bookings;
  }

  /** The nights it shows as taken: its bookings and its import. */
  blocked(): DateRange[] {
    return mergeRanges([...this.#bookings.map((b) => b.range), ...this.importedNights()]);
  }

  importedNights(): DateRange[] {
    return mergeRanges(this.#imported.map((event) => event.range));
  }

  /** A guest tries to book. Refused if any night is blocked here, as far as this site knows. */
  book(start: string, end: string, guest = "Guest Example"): BookResult {
    const range = { start: toCalendarDate(start), end: toCalendarDate(end) };
    if (!(range.start < range.end)) return { ok: false, reason: "invalid" };
    // Free only if taking away every blocked night leaves the stay whole.
    const free = subtractRanges([range], this.blocked());
    if (free.length !== 1 || free[0]?.start !== range.start || free[0]?.end !== range.end) {
      return { ok: false, reason: "blocked" };
    }
    const uid = `stay-${++this.#counter}@${this.name}.example`;
    this.#bookings.push({ uid, range, guest });
    return { ok: true, uid };
  }

  /** A guest cancels. The event leaves the published calendar at once. */
  cancel(uid: string): boolean {
    const before = this.#bookings.length;
    this.#bookings = this.#bookings.filter((booking) => booking.uid !== uid);
    return this.#bookings.length < before;
  }

  /** The site refreshes its import with what it downloaded. */
  refresh(download: Download): ImportResult {
    const result = this.#import(download);
    this.refreshes.push(result);
    return result;
  }

  #import({ status, body }: Download): ImportResult {
    if (status !== 200 || body === undefined) return { kind: "kept", why: "status" };
    const reading = readFeed(body, { propertyTimeZone: "UTC" });
    if (reading.status === "rejected") return { kind: "kept", why: "unreadable" };
    if (reading.status === "incomplete") return { kind: "kept", why: "incomplete" };
    this.#imported = reading.claims.flatMap((claim) =>
      claim.ranges.map((range) => ({ uid: claim.key.replace(/^uid:/, ""), range })),
    );
    return { kind: "imported", events: this.#imported.length };
  }

  /** The calendar it publishes. */
  calendar(): string {
    const events = this.#bookings.map((booking) => ({
      uid: booking.uid,
      range: booking.range,
      summary: this.guestNames ? booking.guest : "Reserved",
    }));
    if (this.reExport !== "none") {
      for (const event of this.#imported) {
        events.push({
          uid:
            this.reExport === "same-uid"
              ? event.uid
              : // Its own ID, made from the dates, as a site would make one.
                `imported-${compact(event.range.start)}-${compact(event.range.end)}@${this.name}.example`,
          range: event.range,
          summary: "Not available",
        });
      }
    }
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      `PRODID:-//Rental Sync lab//Simulated ${this.name}//EN`,
    ];
    for (const event of events) {
      lines.push(
        "BEGIN:VEVENT",
        `UID:${event.uid}`,
        "DTSTAMP:20270101T000000Z",
        `DTSTART;VALUE=DATE:${compact(event.range.start)}`,
        `DTEND;VALUE=DATE:${compact(event.range.end)}`,
        `SUMMARY:${event.summary}`,
        "END:VEVENT",
      );
    }
    lines.push("END:VCALENDAR", "");
    return lines.join("\r\n");
  }
}

function compact(day: CalendarDate): string {
  return day.replaceAll("-", "");
}

/** `day` plus `n` nights, for tests that count from a start date. */
export const after = (day: string, n: number): CalendarDate => addDays(toCalendarDate(day), n);
