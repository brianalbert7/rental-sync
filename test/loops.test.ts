import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDays,
  applyPlan,
  type DateRange,
  dateRange,
  type EchoOptions,
  type ExternalBlock,
  mergeRanges,
  type Occupancy,
  occupancyOf,
  outboundRanges,
  planSync,
  readFeed,
  reportConflicts,
  toCalendarDate,
  unavailableRanges,
  writeCalendar,
} from "../src/index.js";
import { calendar, event, NEW_YORK, short, stay } from "./helpers.js";

/**
 * What a site does with the events it imports from us when it exports its own
 * calendar: leave them out, keep our IDs, use its own ID, or a new ID each time.
 */
type Habit = "leaves-out" | "keeps-id" | "own-id" | "new-id-each-time";

const TODAY = toCalendarDate("2027-06-01");
const START = Date.parse("2027-06-01T10:00:00Z");
const HOUR = 3_600_000;

/** A booking site that imports our calendar and publishes its own. */
class Site {
  readonly bookings = new Map<string, DateRange>();
  imported = calendar();
  #exports = 0;

  constructor(
    readonly name: string,
    readonly habit: Habit,
  ) {}

  export(): string {
    this.#exports += 1;
    const own = [...this.bookings].map(([id, r]) => stay(`${id}@${this.name}`, r.start, r.end));
    const reading = readFeed(this.imported, NEW_YORK);
    const copies = (reading.status === "rejected" ? [] : reading.claims).flatMap(
      ({ key, ranges }) =>
        ranges.flatMap((range) => {
          const { start, end } = range;
          if (this.habit === "leaves-out") return [];
          if (this.habit === "keeps-id") return [stay(key.slice("uid:".length), start, end)];
          const changing = this.habit === "own-id" ? "" : `-${this.#exports}`;
          return [stay(`copy-${start}-${end}${changing}@${this.name}`, start, end)];
        }),
    );
    return calendar(...own, ...copies);
  }
}

/** Our side: one property, its own stays, and a source for each site. Every release is approved. */
class Host {
  readonly local = new Map<string, DateRange>();
  readonly blocks = new Map<string, readonly ExternalBlock[]>();
  hours = 0;

  constructor(
    readonly sites: readonly Site[],
    readonly tracksEchoes = true,
  ) {}

  occupancies(): Occupancy[] {
    return [
      ...[...this.local].map(([id, r]) => ({
        id,
        propertyId: "p",
        sourceId: null,
        ranges: [r],
      })),
      ...[...this.blocks.values()].flat().map((block) => occupancyOf(block, "p")),
    ];
  }

  sentTo(site: Site): DateRange[] {
    return outboundRanges(this.occupancies(), {
      propertyId: "p",
      destination: site.name,
      today: TODAY,
    });
  }

  taken(): string[] {
    return short(unavailableRanges(this.occupancies(), "p"));
  }

  read(site: Site, verdict?: NonNullable<EchoOptions["verdict"]>, sent = this.sentTo(site)): void {
    const stored = this.blocks.get(site.name) ?? [];
    const plan = planSync({
      sourceId: site.name,
      stored,
      reading: readFeed(site.export(), {
        ...NEW_YORK,
        ownCalendarIds: this.sites.map((each) => `calendar-for-${each.name}`),
      }),
      now: new Date(START + this.hours * HOUR),
      today: TODAY,
      approveRelease: () => true,
      ...(this.tracksEchoes ? { echoes: { sent, ...(verdict ? { verdict } : {}) } } : {}),
    });
    this.blocks.set(site.name, applyPlan(stored, plan));
  }

  publish(): void {
    for (const site of this.sites) {
      site.imported = writeCalendar(this.sentTo(site), {
        calendarId: `calendar-for-${site.name}`,
        now: new Date(START + this.hours * HOUR),
      });
    }
  }

  /** An hour passes: every site imports our calendar, then we read every site's. */
  hour(order: readonly Site[] = this.sites): void {
    this.hours += 1;
    this.publish();
    for (const site of order) this.read(site);
  }

  settle(hours = 24): void {
    for (let i = 0; i < hours; i++) this.hour();
  }
}

const stayA = dateRange("2027-06-10", "2027-06-15");
const bothWays: Habit[] = ["own-id", "new-id-each-time"];

describe("a cancelled stay does not live on between two sites", () => {
  it.each<Habit>(["leaves-out", "keeps-id", ...bothWays])("when sites use: %s", (habit) => {
    const [a, b] = [new Site("a", habit), new Site("b", habit)];
    const host = new Host([a, b]);

    a.bookings.set("1", stayA);
    host.settle();
    expect(short(host.sentTo(b))).toEqual(short([stayA]));
    expect(host.sentTo(a)).toEqual([]);

    a.bookings.clear();
    host.settle();
    expect(host.taken()).toEqual([]);

    host.local.set("owner", stayA);
    host.settle();
    host.local.clear();
    host.settle();
    expect(host.taken()).toEqual([]);
  });

  it.each(bothWays)("and it would without tracking echoes (%s)", (habit) => {
    const [a, b] = [new Site("a", habit), new Site("b", habit)];
    const host = new Host([a, b], false);
    host.local.set("owner", stayA);
    host.settle();
    host.local.clear();
    host.settle(200);
    expect(host.taken()).toEqual(short([stayA]));
  });
});

describe("suspected copies", () => {
  it("still block their nights, and are called likely copies", () => {
    const b = new Site("b", "own-id");
    const host = new Host([b]);
    host.local.set("owner", stayA);
    host.settle(2);
    expect(host.blocks.get("b")).toMatchObject([{ echo: { unsentSince: null } }]);
    host.local.clear();
    expect(host.taken()).toEqual(short([stayA]));
    host.local.set("owner", stayA);
    const names = { today: TODAY, nameOf: (id: string | null) => id ?? "your calendar" };
    expect(reportConflicts(host.occupancies(), names)).toMatchObject([{ likelyCopy: true }]);
  });

  it("turn out to be real if the site keeps them after we stop sending them", () => {
    const [a, b] = [new Site("a", "leaves-out"), new Site("b", "leaves-out")];
    const host = new Host([a, b]);
    host.local.set("owner", stayA);
    host.hour();
    a.bookings.set("1", stayA); // A genuine double booking, which looks like a copy.
    host.hour();
    expect(host.blocks.get("a")?.[0]?.echo).not.toBeNull();

    host.local.clear();
    host.settle(6);
    expect(host.sentTo(b)).toEqual([]);
    expect(host.taken()).toEqual(short([stayA]));
    host.settle(1);
    expect(short(host.sentTo(b))).toEqual(short([stayA]));
  });

  it.each(bothWays)(
    "stay copies while a slow site still shows them, but not for ever (%s)",
    (habit) => {
      const [slow, b] = [new Site("slow", habit), new Site("b", "leaves-out")];
      const host = new Host([slow, b]);
      host.local.set("owner", stayA);
      host.hour();
      host.local.clear();
      // It keeps showing the old import, and new IDs must not restart the wait.
      for (let hour = 0; hour < 6; hour++) {
        host.hours += 1;
        host.read(slow);
        expect(host.sentTo(b)).toEqual([]);
        expect(host.taken()).toEqual(short([stayA]));
      }
      host.hours += 1;
      host.read(slow);
      expect(short(host.sentTo(b))).toEqual(short([stayA]));
    },
  );

  it("are named as copies when their release is proposed", () => {
    const b = new Site("b", "own-id");
    const host = new Host([b]);
    host.local.set("owner", stayA);
    host.hour();
    host.local.clear();
    host.publish();
    const stored = host.blocks.get("b") ?? [];
    const plan = planSync({
      sourceId: "b",
      stored,
      reading: readFeed(b.export(), NEW_YORK),
      now: new Date(START + 2 * HOUR),
      today: TODAY,
      echoes: { sent: host.sentTo(b) },
    });
    expect(plan.awaitingApproval).toMatchObject([{ reason: "missing", suspectedEcho: true }]);
    expect(applyPlan(stored, plan)[0]?.echo).not.toBeNull();
  });

  it("are real at once if they grow by nights we never sent", () => {
    const [a, b] = [new Site("a", "leaves-out"), new Site("b", "leaves-out")];
    const host = new Host([a, b]);
    host.local.set("owner", stayA);
    a.bookings.set("1", stayA);
    host.hour();
    a.bookings.set("1", dateRange("2027-06-10", "2027-06-17"));
    host.hour();
    expect(host.blocks.get("a")?.[0]?.echo).toBeNull();
    expect(short(host.sentTo(b))).toEqual(["2027-06-10/2027-06-17"]);
  });

  it("can be settled by a person", () => {
    const [a, b] = [new Site("a", "leaves-out"), new Site("b", "leaves-out")];
    const host = new Host([a, b]);
    host.local.set("owner", stayA);
    a.bookings.set("1", stayA);
    host.hour();
    host.read(a, () => "own");
    host.hour();
    expect(host.blocks.get("a")?.[0]?.echo).toBeNull();
    host.local.clear();
    expect(short(host.sentTo(b))).toEqual(short([stayA]));
  });

  /** The owner's stay reaches both sites and is cancelled before we read either of them. */
  function shortLived() {
    const [a, b] = [new Site("a", "own-id"), new Site("b", "own-id")];
    const host = new Host([a, b]);
    host.local.set("owner", stayA);
    host.publish();
    host.local.clear();
    return { a, b, host };
  }

  it("are found even for a stay that came and went between two reads", () => {
    const { a, b, host } = shortLived();
    host.read(a);
    host.read(b);
    expect(host.blocks.get("a")?.[0]?.echo).toBeNull();
    expect(host.blocks.get("b")?.[0]?.echo).not.toBeNull();
    host.settle();
    expect(host.taken()).toEqual([]);
  });

  it("need a person if, besides, both sites were read at the same moment", () => {
    const { a, b, host } = shortLived();
    // Neither read can see the other's result yet.
    const sent = { a: host.sentTo(a), b: host.sentTo(b) };
    host.read(a, undefined, sent.a);
    host.read(b, undefined, sent.b);
    host.settle(48);
    // Wrong, but in the safe direction, and visible.
    expect(host.taken()).toEqual(short([stayA]));
    const names = { today: TODAY, nameOf: (id: string | null) => id ?? "your calendar" };
    expect(reportConflicts(host.occupancies(), names)).toHaveLength(1);

    host.read(a, () => "copy");
    host.settle();
    expect(host.taken()).toEqual([]);
  });
});

describe("with random bookings and cancellations", () => {
  const range = fc
    .tuple(fc.nat({ max: 20 }), fc.integer({ min: 1, max: 6 }))
    .map(([from, length]) =>
      dateRange(addDays(TODAY, 2 + from), addDays(TODAY, 2 + from + length)),
    );
  const step = fc.record({
    who: fc.nat({ max: 3 }),
    id: fc.constantFrom("1", "2"),
    range: fc.option(range),
    reversed: fc.boolean(),
  });
  const habit = fc.constantFrom<Habit>("leaves-out", "keeps-id", "own-id", "new-id-each-time");

  it("real bookings are always blocked, and once things settle nothing else is", () => {
    fc.assert(
      fc.property(
        fc.array(habit, { minLength: 2, maxLength: 3 }),
        fc.array(step, { minLength: 1, maxLength: 12 }),
        (habits, steps) => {
          const sites = habits.map((each, i) => new Site(`s${i}`, each));
          const host = new Host(sites);
          const real = () =>
            mergeRanges([
              ...host.local.values(),
              ...sites.flatMap((s) => [...s.bookings.values()]),
            ]);

          for (const { who, id, range, reversed } of steps) {
            const place = sites[who]?.bookings ?? host.local;
            if (range) place.set(id, range);
            else place.delete(id);
            host.hour(reversed ? [...sites].reverse() : sites);
            const taken = host.occupancies().flatMap((o) => o.ranges);
            expect(short(mergeRanges([...taken, ...real()]))).toEqual(short(mergeRanges(taken)));
          }

          host.settle(40);
          expect(host.taken()).toEqual(short(real()));
          for (const site of sites) {
            // Together with what it knows itself, each site hears about everything.
            const knows = mergeRanges([...host.sentTo(site), ...site.bookings.values()]);
            expect(short(knows)).toEqual(short(real()));
          }
        },
      ),
      { numRuns: 1_000 },
    );
    // Simulates weeks of syncing a thousand times over, which takes a few seconds.
  }, 60_000);
});

describe("a partly unreadable site that gives its events new IDs", () => {
  const nights = [dateRange("2027-07-01", "2027-07-05")];
  const broken = event("UID:broken", "DTSTART;VALUE=DATE:20270231");

  /** One source, read at a chosen hour. Returns what its blocks make us publish to another site. */
  function site() {
    let blocks: ExternalBlock[] = [];
    return {
      blocks: () => blocks,
      read(id: string, hours: number, echoes: EchoOptions, partial = true) {
        const text = calendar(
          stay("other", "2027-09-01", "2027-09-02"),
          stay(id, "2027-07-01", "2027-07-05"),
          ...(partial ? [broken] : []),
        );
        const plan = planSync({
          sourceId: "one",
          stored: blocks,
          reading: readFeed(text, NEW_YORK),
          now: new Date(START + hours * HOUR),
          today: TODAY,
          echoes,
        });
        blocks = applyPlan(blocks, plan);
        const published = outboundRanges(
          blocks.map((block) => occupancyOf(block, "p")),
          { propertyId: "p", destination: "two", today: TODAY },
        );
        return published.filter((range) => range.start === "2027-07-01");
      },
    };
  }

  it("has its own booking published where a copy of ours was", () => {
    const s = site();
    expect(s.read("copy", 0, { sent: nights })).toEqual([]);
    // Our stay is cancelled. The site still shows the nights, under new IDs.
    for (let hour = 1; hour <= 6; hour++)
      expect(s.read(`new${hour}`, hour, { sent: [] })).toEqual([]);
    for (let hour = 7; hour <= 50; hour++)
      expect(s.read(`new${hour}`, hour, { sent: [] })).toEqual(nights);
    // "other", the copy, the start of its grace period, and the site's own booking.
    expect(s.blocks()).toHaveLength(4);
  });

  // The known limit in decision 18. It must end with the grace period.
  it.each([true, false])(
    "may have a renamed booking taken for a copy, for a while (%s)",
    (partial) => {
      const s = site();
      expect(s.read("booked", 0, { sent: [] }, false)).toEqual(nights);
      if (partial) expect(s.read("renamed", 1, { sent: [] })).toEqual(nights);
      // We happen to have a stay on the same nights, which is then cancelled.
      expect(s.read("renamed", 2, { sent: nights }, false)).toEqual([]);
      expect(s.read("renamed", 3, { sent: [] }, false)).toEqual([]);
      expect(s.read("renamed", 8, { sent: [] }, false)).toEqual([]);
      expect(s.read("renamed", 9, { sent: [] }, false)).toEqual(nights);
    },
  );

  it("lets a person correct a mark on a block that the read did not show", () => {
    const s = site();
    s.read("first", 0, { sent: nights });
    expect(s.read("second", 1, { sent: nights })).toEqual([]);
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:first", "uid:other"]);
    const verdict = (key: string) => (key === "uid:first" ? "own" : undefined);
    expect(s.read("third", 2, { sent: nights, verdict })).toEqual(nights);
    expect(s.read("fourth", 3, { sent: nights })).toEqual(nights);
  });
});
