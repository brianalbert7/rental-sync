import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDays,
  dateRange,
  findConflicts,
  nightsOf,
  type Occupancy,
  occupancyOf,
  toCalendarDate,
  unavailableRanges,
} from "../src/index.js";
import { short } from "./helpers.js";

function taken(
  id: string,
  start: string,
  end: string,
  sourceId: string | null = id,
  propertyId = "p1",
): Occupancy {
  return { id, propertyId, sourceId, ranges: [dateRange(start, end)] };
}

describe("findConflicts", () => {
  it("reports the shared nights of two sources", () => {
    const found = findConflicts([
      taken("airbnb", "2027-06-10", "2027-06-15"),
      taken("vrbo", "2027-06-13", "2027-06-18"),
    ]);
    expect(found).toMatchObject([{ a: { id: "airbnb" }, b: { id: "vrbo" }, sameNights: false }]);
    expect(short(found[0]?.nights ?? [])).toEqual(["2027-06-13/2027-06-15"]);
  });

  it("allows arrival on a departure day", () => {
    expect(
      findConflicts([
        taken("a", "2027-06-10", "2027-06-15"),
        taken("b", "2027-06-15", "2027-06-18"),
      ]),
    ).toEqual([]);
  });

  it("marks exact copies but still reports them", () => {
    expect(
      findConflicts([
        taken("a", "2027-06-10", "2027-06-15"),
        taken("b", "2027-06-10", "2027-06-15"),
      ]),
    ).toMatchObject([{ sameNights: true }]);
  });

  it("includes the host's own stays, and two events of one source", () => {
    expect(
      findConflicts([
        taken("local", "2027-06-10", "2027-06-15", null),
        taken("e1", "2027-06-11", "2027-06-12", "s"),
        taken("e2", "2027-06-11", "2027-06-13", "s"),
      ]).map(({ a, b }) => [a.id, b.id]),
    ).toEqual([
      ["e1", "local"],
      ["e2", "local"],
      ["e1", "e2"],
    ]);
  });

  it("never compares different properties", () => {
    const a = taken("a", "2027-06-10", "2027-06-15");
    expect(findConflicts([a, { ...a, id: "b", propertyId: "p2" }])).toEqual([]);
  });

  it("finds the same pairs as comparing every night of every pair", () => {
    const origin = toCalendarDate("2027-06-01");
    const range = fc
      .tuple(fc.nat({ max: 20 }), fc.integer({ min: 1, max: 6 }))
      .map(([from, length]) => dateRange(addDays(origin, from), addDays(origin, from + length)));
    const list = fc.array(
      fc.record({
        propertyId: fc.constantFrom("p1", "p2"),
        ranges: fc.array(range, { minLength: 1, maxLength: 3 }),
      }),
      { maxLength: 7 },
    );
    fc.assert(
      fc.property(list, (items) => {
        const all = items.map((item, i) => ({ ...item, id: `o${i}`, sourceId: null }));
        const expected = all.flatMap((a, i) =>
          all.slice(i + 1).flatMap((b) => {
            const mine = new Set(a.ranges.flatMap(nightsOf));
            const shared = new Set(b.ranges.flatMap(nightsOf)).intersection(mine);
            return a.propertyId === b.propertyId && shared.size > 0
              ? [`${a.id} ${b.id} ${[...shared].sort()}`]
              : [];
          }),
        );
        const found = findConflicts(all).map(
          ({ a, b, nights }) => `${a.id} ${b.id} ${nights.flatMap(nightsOf)}`,
        );
        expect(found.sort()).toEqual(expected.sort());
      }),
      { numRuns: 500 },
    );
  });
});

describe("unavailableRanges", () => {
  it("keeps a night taken while anything still needs it", () => {
    const local = taken("local", "2027-06-10", "2027-06-12", null);
    const external = taken("a", "2027-06-11", "2027-06-15");
    expect(short(unavailableRanges([local, external], "p1"))).toEqual(["2027-06-10/2027-06-15"]);
    expect(short(unavailableRanges([local], "p1"))).toEqual(["2027-06-10/2027-06-12"]);
    expect(unavailableRanges([local], "p2")).toEqual([]);
  });

  it("takes blocks straight from a store", () => {
    const block = {
      sourceId: "s",
      key: "uid:a",
      ranges: [dateRange("2027-06-10", "2027-06-12")],
      pendingRelease: null,
    };
    expect(short(unavailableRanges([occupancyOf(block, "p1")], "p1"))).toEqual([
      "2027-06-10/2027-06-12",
    ]);
  });
});
