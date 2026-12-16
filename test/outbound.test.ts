import { describe, expect, it } from "vitest";
import { toCalendarDate } from "../src/dates.js";
import { parseOwnUid } from "../src/ical/write.js";
import { dateRange, type Occupancy, outboundRanges, writeCalendar } from "../src/index.js";
import { calendar, codes, NEW_YORK, read, short, stay } from "./helpers.js";

const ID = "3f1c9a52-0000-4000-8000-000000000001";
const options = { calendarId: ID, now: new Date("2027-06-01T12:34:56.789Z") };
const june = [dateRange("2027-06-10", "2027-06-15"), dateRange("2027-06-20", "2027-06-22")];

describe("writeCalendar", () => {
  it("writes exactly this", () => {
    expect(writeCalendar(june.slice(0, 1), options)).toBe(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Rental Sync//Availability//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "BEGIN:VEVENT",
        `UID:20270610-20270615.${ID}@rental-sync`,
        "DTSTAMP:20270601T123456Z",
        "DTSTART;VALUE=DATE:20270610",
        "DTEND;VALUE=DATE:20270615",
        "SUMMARY:Not available",
        "TRANSP:OPAQUE",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  });

  it("can be read back without any problem", () => {
    const reading = read(writeCalendar(june, options));
    expect(reading.issues).toEqual([]);
    expect(reading.claims.flatMap((claim) => short(claim.ranges))).toEqual(short(june));
    expect(read(writeCalendar([], options))).toMatchObject({ status: "complete", claims: [] });
  });

  it("does not show where one stay ends and the next begins", () => {
    const two = [dateRange("2027-06-10", "2027-06-12"), dateRange("2027-06-12", "2027-06-15")];
    expect(writeCalendar(two, options)).toBe(writeCalendar(june.slice(0, 1), options));
  });

  it("keeps lines short enough to need no folding", () => {
    const longest = writeCalendar(june, { ...options, calendarId: "a".repeat(36) });
    for (const line of longest.split("\r\n")) expect(line.length).toBeLessThanOrEqual(75);
  });

  it.each(["short", "a".repeat(37), "Beach House 12", "abcdefgh\r\nX:1", ""])(
    "refuses the calendarId %j",
    (calendarId) => {
      expect(() => writeCalendar(june, { ...options, calendarId })).toThrow(RangeError);
    },
  );
});

describe("our own events coming back", () => {
  const own = { ...NEW_YORK, ownCalendarIds: [ID] };
  const text = writeCalendar(june, options);

  it("are skipped, with a notice", () => {
    const reading = read(text, own);
    expect(reading).toMatchObject({ status: "complete", claims: [], withdrawals: [] });
    expect(codes(reading)).toEqual(["own-event-skipped", "own-event-skipped"]);
  });

  it("count as ordinary events when the calendar is not ours", () => {
    const other = { ...NEW_YORK, ownCalendarIds: ["some-other-calendar"] };
    expect(read(text, other).claims).toHaveLength(2);
    expect(read(text).claims).toHaveLength(2);
  });

  it("count as ordinary events when the site changed their dates", () => {
    const uid = `20270610-20270615.${ID}@rental-sync`;
    const reading = read(calendar(stay(uid, "2027-06-10", "2027-06-16")), own);
    expect(reading.claims.flatMap((claim) => short(claim.ranges))).toEqual([
      "2027-06-10/2027-06-16",
    ]);
  });

  it("are not confused with look-alikes", () => {
    expect(parseOwnUid(`20270610-20270615.${ID}@rental-sync`)).not.toBeNull();
    expect(parseOwnUid(`20270231-20270615.${ID}@rental-sync`)).toBeNull();
    expect(parseOwnUid(`x20270610-20270615.${ID}@rental-sync`)).toBeNull();
    expect(parseOwnUid("")).toBeNull();
  });
});

describe("outboundRanges", () => {
  const taken = (id: string, more: Partial<Occupancy>): Occupancy => ({
    id,
    propertyId: "p1",
    sourceId: null,
    ranges: june,
    ...more,
  });
  const today = toCalendarDate("2027-06-01");
  const sendTo = (destination: string | null, ...list: Occupancy[]) =>
    short(outboundRanges(list, { propertyId: "p1", destination, today }));

  it("never sends a site its own blocks", () => {
    const block = taken("a", { sourceId: "airbnb" });
    expect(sendTo("airbnb", block)).toEqual([]);
    expect(sendTo("vrbo", block)).toEqual(short(june));
    expect(sendTo(null, block)).toEqual(short(june));
  });

  it("sends the host's own stays to everyone", () => {
    expect(sendTo("airbnb", taken("local", {}))).toEqual(short(june));
    expect(sendTo(null, taken("local", {}))).toEqual(short(june));
  });

  it("leaves out suspected copies and other properties", () => {
    expect(sendTo("vrbo", taken("a", { sourceId: "airbnb", suspectedEcho: true }))).toEqual([]);
    expect(sendTo("vrbo", taken("a", { propertyId: "p2" }))).toEqual([]);
  });

  it("drops stays that are over but does not trim a current one", () => {
    const options = { propertyId: "p1", destination: null, today: toCalendarDate("2027-06-21") };
    expect(short(outboundRanges([taken("a", {})], options))).toEqual(["2027-06-20/2027-06-22"]);
  });
});
