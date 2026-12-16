import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDays,
  dateRange,
  intersectRanges,
  mergeRanges,
  nightsOf,
  parseCalendarDate,
  rangesFrom,
  subtractRanges,
  toCalendarDate,
} from "../src/dates.js";
import { dayAt, instantOf, isTimeZone } from "../src/time-zone.js";

describe("calendar days", () => {
  it.each([
    "2027-02-31",
    "2027-13-01",
    "2027-00-10",
    "2027-6-1",
    "20270601",
    "0001-01-01",
    "",
    "garbage",
  ])("refuses %j", (value) => {
    expect(parseCalendarDate(value)).toBeNull();
    expect(() => toCalendarDate(value)).toThrow(RangeError);
  });

  it("knows leap years", () => {
    expect(parseCalendarDate("2028-02-29")).toBe("2028-02-29");
    expect(parseCalendarDate("2027-02-29")).toBeNull();
  });

  it("counts days across daylight saving changes and year ends", () => {
    expect(addDays(toCalendarDate("2027-03-13"), 2)).toBe("2027-03-15");
    expect(addDays(toCalendarDate("2027-11-06"), 2)).toBe("2027-11-08");
    expect(addDays(toCalendarDate("2027-12-31"), 1)).toBe("2028-01-01");
  });
});

describe("ranges", () => {
  it("does not count the check-out day as a night", () => {
    expect(nightsOf(dateRange("2027-06-10", "2027-06-13"))).toEqual([
      "2027-06-10",
      "2027-06-11",
      "2027-06-12",
    ]);
  });

  it("must end after it starts", () => {
    expect(() => dateRange("2027-06-10", "2027-06-10")).toThrow(RangeError);
    expect(() => dateRange("2027-06-10", "2027-06-09")).toThrow(RangeError);
  });

  // Ranges are checked against plain sets of nights, which are slow but obvious.
  const origin = toCalendarDate("2027-03-01");
  const ranges = fc.array(
    fc
      .tuple(fc.nat({ max: 30 }), fc.integer({ min: 1, max: 8 }))
      .map(([from, length]) => dateRange(addDays(origin, from), addDays(origin, from + length))),
    { maxLength: 6 },
  );
  const asSet = (list: readonly ReturnType<typeof dateRange>[]) => new Set(list.flatMap(nightsOf));
  const sorted = (set: Set<string>) => [...set].sort();

  it("merge, subtract, intersect and trim agree with sets of nights", () => {
    fc.assert(
      fc.property(ranges, ranges, fc.nat({ max: 35 }), (a, b, offset) => {
        const [x, y] = [asSet(a), asSet(b)];
        const day = addDays(origin, offset);
        expect(mergeRanges(a).flatMap(nightsOf)).toEqual(sorted(x));
        expect(subtractRanges(a, b).flatMap(nightsOf)).toEqual(sorted(x.difference(y)));
        expect(intersectRanges(a, b).flatMap(nightsOf)).toEqual(sorted(x.intersection(y)));
        expect(rangesFrom(a, day).flatMap(nightsOf)).toEqual(sorted(x).filter((n) => n >= day));
      }),
      { numRuns: 500 },
    );
  });
});

describe("time zones", () => {
  it("gives the property's day, not the server's", () => {
    const instant = new Date("2027-06-11T03:00:00Z");
    expect(dayAt(instant, "America/New_York")).toBe("2027-06-10");
    expect(dayAt(instant, "Pacific/Auckland")).toBe("2027-06-11");
  });

  it("uses the offset in force on the day", () => {
    const noon = (day: string) => ({ day: toCalendarDate(day), secondsOfDay: 12 * 3600 });
    const iso = (day: string) => new Date(instantOf(noon(day), "America/New_York")).toISOString();
    expect(iso("2027-03-13")).toBe("2027-03-13T17:00:00.000Z");
    expect(iso("2027-03-14")).toBe("2027-03-14T16:00:00.000Z");
    expect(iso("2027-11-07")).toBe("2027-11-07T17:00:00.000Z");
  });

  it("is right in the hours just after a clock change", () => {
    const at = (day: string, hour: number) =>
      new Date(
        instantOf({ day: toCalendarDate(day), secondsOfDay: hour * 3600 }, "America/New_York"),
      ).toISOString();
    expect(at("2027-03-14", 4)).toBe("2027-03-14T08:00:00.000Z");
    expect(at("2027-11-07", 3)).toBe("2027-11-07T08:00:00.000Z");
  });

  it("accepts names only", () => {
    expect(isTimeZone("America/New_York")).toBe(true);
    expect(isTimeZone("Eastern Standard Time")).toBe(false);
    expect(isTimeZone("+05:00")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });
});
