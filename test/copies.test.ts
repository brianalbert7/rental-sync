/**
 * The same stay on two sites. Owners copy bookings by hand or link calendars,
 * so one stay can arrive twice, and a real double booking looks just the same.
 *
 * `taken()` is about our side only. A night can be closed here and open on a
 * site, so most tests also ask what each site could still sell.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDays,
  applyPlan,
  approveReleases,
  type DateRange,
  dateRange,
  type ExternalBlock,
  findConflicts,
  mergeRanges,
  type Occupancy,
  occupancyOf,
  outboundRanges,
  planSync,
  type ReleaseProposal,
  readFeed,
  type SyncPlan,
  subtractRanges,
  toCalendarDate,
  unavailableRanges,
  writeCalendar,
} from "../src/index.js";
import { NEW_YORK, short } from "./helpers.js";
import { type Answer, type Habits, PLAIN, Platform } from "./platform.js";

const TODAY = toCalendarDate("2027-06-01");
const START = Date.parse("2027-06-01T10:00:00Z");
const stayA = dateRange("2027-07-01", "2027-07-05");
const nothing = () => false;

/** Our side: one property, its own blocks, and the calendars of its sites. */
class Ours {
  readonly own = new Map<string, DateRange>();
  readonly #blocks = new Map<string, readonly ExternalBlock[]>();
  readonly #sendsTo = new Set<string>();
  hour = 0;

  constructor(
    readonly sites: readonly Platform[],
    readonly echoes = false,
  ) {}

  blocks(site: Platform): readonly ExternalBlock[] {
    return this.#blocks.get(site.name) ?? [];
  }

  startSending(...sites: Platform[]): void {
    for (const site of sites) this.#sendsTo.add(site.name);
  }

  stopSending(site: Platform): void {
    this.#sendsTo.delete(site.name);
  }

  occupancies(): Occupancy[] {
    return [
      ...[...this.own].map(([id, range]) => ({
        id,
        propertyId: "p",
        sourceId: null,
        ranges: [range],
      })),
      ...[...this.#blocks.values()].flat().map((block) => occupancyOf(block, "p")),
    ];
  }

  taken(): string[] {
    return short(unavailableRanges(this.occupancies(), "p"));
  }

  sentTo(site: Platform): DateRange[] {
    if (!this.#sendsTo.has(site.name)) return [];
    const options = { propertyId: "p", destination: site.name, today: TODAY };
    return outboundRanges(this.occupancies(), options);
  }

  /** What our address for this site says when the site asks. */
  answerTo(site: Platform): Answer {
    if (!this.#sendsTo.has(site.name)) return 404;
    return writeCalendar(this.sentTo(site), {
      calendarId: `calendar-for-${site.name}`,
      now: this.#now(),
    });
  }

  read(site: Platform, approve: (release: ReleaseProposal) => boolean = nothing): SyncPlan {
    const stored = this.blocks(site);
    const plan = planSync({
      sourceId: site.name,
      stored,
      reading: readFeed(site.calendar(), {
        ...NEW_YORK,
        ownCalendarIds: this.sites.map((each) => `calendar-for-${each.name}`),
      }),
      now: this.#now(),
      today: TODAY,
      approveRelease: approve,
      ...(this.echoes ? { echoes: { sent: this.sentTo(site) } } : {}),
    });
    this.#blocks.set(site.name, applyPlan(stored, plan));
    return plan;
  }

  #now(): Date {
    return new Date(START + this.hour * 3_600_000);
  }
}

function pair(habits: Habits = PLAIN, echoes = false) {
  const [airbnb, vrbo] = [new Platform("airbnb", habits), new Platform("vrbo", habits)];
  const ours = new Ours([airbnb, vrbo], echoes);
  const readBoth = (approve = nothing as (release: ReleaseProposal) => boolean) => {
    ours.read(airbnb, approve);
    ours.read(vrbo, approve);
  };
  /** Both sites read our calendar once. */
  const deliver = () => {
    for (const site of [airbnb, vrbo]) site.import("ours", ours.answerTo(site));
  };
  return { airbnb, vrbo, ours, readBoth, deliver };
}

describe("one stay on two calendars", () => {
  it("is kept twice, and reported, never joined", () => {
    const { airbnb, vrbo, ours, readBoth } = pair();
    airbnb.book("guest", stayA);
    vrbo.block("copy", stayA);
    for (let i = 0; i < 5; i++) readBoth();

    expect(ours.blocks(airbnb)).toHaveLength(1);
    expect(ours.blocks(vrbo)).toHaveLength(1);
    expect(findConflicts(ours.occupancies())).toMatchObject([
      { sameNights: true, likelyCopy: false, nights: [stayA] },
    ]);
  });

  it.each(["airbnb", "vrbo"] as const)(
    "opens here only after a release of each calendar (%s goes first)",
    (first) => {
      const { airbnb, vrbo, ours, readBoth } = pair();
      airbnb.book("guest", stayA);
      vrbo.block("copy", stayA);
      readBoth();

      const [one, other] = first === "airbnb" ? [airbnb, vrbo] : [vrbo, airbnb];
      const remove = (site: Platform) =>
        site === airbnb ? airbnb.cancel("guest") : vrbo.unblock("copy");
      remove(one);
      ours.read(one, () => true);
      expect(ours.blocks(one)).toEqual([]);
      expect(ours.taken()).toEqual(short([stayA]));

      remove(other);
      ours.read(other);
      expect(ours.taken()).toEqual(short([stayA]));
      ours.read(other, () => true);
      expect(ours.taken()).toEqual([]);
    },
  );

  it("was a real double booking after all: the other guest's nights stay closed", () => {
    const { airbnb, vrbo, ours, readBoth } = pair();
    expect(airbnb.book("one", stayA)).toBe(true);
    expect(vrbo.book("two", stayA)).toBe(true);
    readBoth();
    airbnb.cancel("one");
    ours.startSending(airbnb);
    ours.read(airbnb, () => true);

    expect(ours.taken()).toEqual(short([stayA]));
    expect(short(ours.sentTo(airbnb))).toEqual(short([stayA]));
  });

  it("is a separate question for each stay inside one long entry", () => {
    const { airbnb, vrbo, ours, readBoth } = pair();
    airbnb.block("all", dateRange("2027-07-01", "2027-07-10"));
    vrbo.book("1", dateRange("2027-07-01", "2027-07-04"));
    vrbo.book("2", dateRange("2027-07-04", "2027-07-06"));
    vrbo.book("3", dateRange("2027-07-06", "2027-07-10"));
    vrbo.book("next door", dateRange("2027-07-10", "2027-07-12"));
    readBoth();

    const found = findConflicts(ours.occupancies());
    expect(found.map((conflict) => short(conflict.nights))).toEqual([
      ["2027-07-01/2027-07-04"],
      ["2027-07-04/2027-07-06"],
      ["2027-07-06/2027-07-10"],
    ]);
    expect(found.every((conflict) => !conflict.sameNights)).toBe(true);
  });

  it("moves on one site only: new nights close at once, old ones wait", () => {
    const { airbnb, vrbo, ours, readBoth } = pair();
    airbnb.book("guest", stayA);
    vrbo.block("copy", stayA);
    readBoth();
    airbnb.cancel("guest");
    airbnb.book("guest", dateRange("2027-07-03", "2027-07-08"));
    const plan = ours.read(airbnb);

    expect(plan.awaitingApproval.map((release) => short(release.ranges))).toEqual([
      ["2027-07-01/2027-07-03"],
    ]);
    expect(ours.taken()).toEqual(["2027-07-01/2027-07-08"]);
    expect(findConflicts(ours.occupancies())).toMatchObject([
      { sameNights: false, nights: [stayA] },
    ]);
  });
});

describe("a night that is closed here can be open on a site", () => {
  it("when both entries are gone and only the first release is approved", () => {
    const { airbnb, vrbo, ours, readBoth, deliver } = pair();
    airbnb.block("by hand", stayA);
    vrbo.block("by hand", stayA);
    ours.startSending(airbnb, vrbo);
    readBoth();
    airbnb.unblock("by hand");
    vrbo.unblock("by hand");
    readBoth();
    deliver();
    expect([airbnb.couldSell(stayA), vrbo.couldSell(stayA)]).toEqual([false, false]);

    ours.read(airbnb, () => true);
    deliver();
    // Vrbo's own release still waits, and a site is never sent its own nights.
    expect(ours.taken()).toEqual(short([stayA]));
    expect([airbnb.couldSell(stayA), vrbo.couldSell(stayA)]).toEqual([false, true]);

    // "Keep it closed everywhere" is a block of our own.
    ours.own.set("kept", stayA);
    deliver();
    expect([airbnb.couldSell(stayA), vrbo.couldSell(stayA)]).toEqual([false, false]);
  });

  it("when the other site dropped its entry after we last read it", () => {
    const { airbnb, vrbo, ours, readBoth, deliver } = pair();
    airbnb.block("by hand", stayA);
    vrbo.block("by hand", stayA);
    ours.startSending(airbnb, vrbo);
    readBoth();
    airbnb.unblock("by hand");
    ours.read(airbnb);
    vrbo.unblock("by hand");
    // Our last read still says that Vrbo has it, so the host must read it again first.
    expect(ours.blocks(vrbo)[0]?.pendingRelease).toBeNull();
    ours.read(airbnb, () => true);
    deliver();
    expect(vrbo.couldSell(stayA)).toBe(true);
  });

  it("when a partly read calendar hides that a guest replaced the copy", () => {
    const { airbnb, vrbo, ours, readBoth } = pair();
    airbnb.book("guest", stayA);
    vrbo.block("copy", stayA);
    readBoth();
    const before = ours.blocks(vrbo);
    vrbo.unblock("copy");
    expect(vrbo.book("someone else", stayA)).toBe(true);

    vrbo.badText = "one-bad-event";
    expect(readFeed(vrbo.calendar(), NEW_YORK).status).toBe("incomplete");
    const partial = ours.read(vrbo);
    // Nothing shows it, so a host must not call the two entries one stay now.
    expect(partial.releasesWithheld).toBe(true);
    expect(ours.blocks(vrbo)).toEqual(before);

    vrbo.badText = null;
    ours.read(vrbo);
    expect(ours.blocks(vrbo).map((block) => block.key)).not.toEqual(before.map((b) => b.key));
    expect(ours.taken()).toEqual(short([stayA]));
  });
});

describe("which of two entries is read first", () => {
  function copyThenRemove(first: "copy" | "booking", echoes: boolean) {
    const { airbnb, vrbo, ours, deliver } = pair(PLAIN, echoes);
    airbnb.book("guest", stayA);
    vrbo.block("copy", stayA);
    ours.startSending(airbnb, vrbo);
    for (const site of first === "copy" ? [vrbo, airbnb] : [airbnb, vrbo]) ours.read(site);
    vrbo.unblock("copy");
    ours.read(vrbo);
    ours.read(airbnb);
    deliver();
    return vrbo.couldSell(stayA);
  }

  it.each(["copy", "booking"] as const)("doesn't matter without `echoes` (%s)", (first) => {
    expect(copyThenRemove(first, false)).toBe(false);
  });

  // The known limit in decision 18: timing can't tell a booking from its copy.
  it("matters with `echoes`: the real booking is taken for the copy", () => {
    expect(copyThenRemove("booking", true)).toBe(false);
    expect(copyThenRemove("copy", true)).toBe(true);
  });
});

/** Small and repeatable, so a failing order can be run again. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    // Not a plain product: that is too large to be exact, and soon repeats.
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return state / 2_147_483_648;
  };
}

describe("a cancelled booking, with every release approved", () => {
  type Link = "none" | "one way" | "other way" | "both ways";
  interface Setup {
    readonly passOn: readonly string[];
    readonly send: boolean;
    readonly link?: Link;
    readonly copied?: boolean;
  }

  function staysClosed({ passOn, send, link = "none", copied = false }: Setup, seed: number) {
    const habits = (name: string) => ({ ...PLAIN, passesOn: passOn.includes(name) });
    const airbnb = new Platform("airbnb", habits("airbnb"));
    const vrbo = new Platform("vrbo", habits("vrbo"));
    const ours = new Ours([airbnb, vrbo]);
    if (send) ours.startSending(airbnb, vrbo);
    const chance = random(seed * 7_919);
    const direct: [Platform, Platform][] = [];
    if (link === "one way" || link === "both ways") direct.push([vrbo, airbnb]);
    if (link === "other way" || link === "both ways") direct.push([airbnb, vrbo]);

    airbnb.book("guest", stayA);
    if (copied) vrbo.block("copy", stayA);
    for (ours.hour = 0; ours.hour < 14 * 24; ours.hour++) {
      if (ours.hour === 24) airbnb.cancel("guest");
      if (ours.hour === 48) vrbo.unblock("copy");
      const steps: (() => void)[] = [];
      for (const site of [airbnb, vrbo]) {
        if (send && chance() < 0.5) {
          steps.push(() => site.import("ours", ours.answerTo(site)));
        }
        steps.push(() => ours.read(site, () => true));
      }
      for (const [to, from] of direct) {
        if (chance() < 0.5) steps.push(() => to.import(from.name, from.calendar()));
      }
      const order = steps.map((step) => ({ step, at: chance() })).sort((a, b) => a.at - b.at);
      for (const { step } of order) step();
    }
    return ours.taken().length > 0;
  }

  const both = ["airbnb", "vrbo"];
  const rows: [string, Omit<Setup, "passOn">, stuck: boolean][] = [
    ["copied by hand, we send", { send: true, copied: true }, true],
    ["linked both ways, we send nothing", { send: false, link: "both ways" }, true],
    ["linked both ways, we send", { send: true, link: "both ways" }, true],
    ["linked one way, we send nothing", { send: false, link: "one way" }, false],
    ["linked the other way, we send nothing", { send: false, link: "other way" }, false],
    ["linked one way, we send", { send: true, link: "one way" }, true],
    ["linked the other way, we send", { send: true, link: "other way" }, true],
  ];
  const runs = Array.from({ length: 20 }, (_, i) => i + 1);

  it.each(rows)("opens if sites don't pass on what they import: %s", (_name, setup) => {
    expect(runs.filter((seed) => staysClosed({ ...setup, passOn: [] }, seed))).toEqual([]);
  });

  it.each(rows)("if both pass it on: %s", (_name, setup, stuck) => {
    const closed = runs.filter((seed) => staysClosed({ ...setup, passOn: both }, seed));
    expect(closed).toEqual(stuck ? runs : []);
  });

  it.each(both)("opens if only one passes it on (%s)", (site) => {
    for (const [, setup] of rows) {
      expect(runs.filter((seed) => staysClosed({ ...setup, passOn: [site] }, seed))).toEqual([]);
    }
  });
});

describe("what an owner does on the sites", () => {
  it("removing a copy is safe once the site has our nights, and not before", () => {
    const { airbnb, vrbo, ours, readBoth, deliver } = pair();
    airbnb.book("guest", stayA);
    vrbo.block("copy", stayA);
    readBoth();
    ours.startSending(airbnb, vrbo);

    vrbo.unblock("copy");
    expect(vrbo.couldSell(stayA)).toBe(true);
    vrbo.block("copy", stayA);

    deliver();
    vrbo.unblock("copy");
    expect(vrbo.couldSell(stayA)).toBe(false);
  });

  it("a direct guest copied to both sites must be entered here before the copies go", () => {
    const run = (enteredHere: boolean) => {
      const { airbnb, vrbo, ours, readBoth, deliver } = pair();
      airbnb.block("copy", stayA);
      vrbo.block("copy", stayA);
      readBoth();
      if (enteredHere) ours.own.set("direct guest", stayA);
      ours.startSending(airbnb, vrbo);
      deliver();
      for (const site of [vrbo, airbnb]) {
        site.unblock("copy");
        ours.read(site, () => true);
        deliver();
      }
      return [airbnb.couldSell(stayA), vrbo.couldSell(stayA)];
    };
    expect(run(true)).toEqual([false, false]);
    expect(run(false)).toEqual([true, true]);
  });

  it("a copy that is longer than the booking leaves a night open", () => {
    const { airbnb, vrbo, ours, readBoth, deliver } = pair();
    airbnb.book("guest", stayA);
    vrbo.block("with cleaning", dateRange("2027-07-01", "2027-07-06"));
    readBoth();
    ours.startSending(vrbo);
    deliver();
    vrbo.unblock("with cleaning");
    expect(vrbo.couldSell(stayA)).toBe(false);
    expect(vrbo.couldSell(dateRange("2027-07-05", "2027-07-06"))).toBe(true);
  });

  it("removing a link opens nights that only the link kept closed", () => {
    const { airbnb, vrbo } = pair();
    airbnb.book("guest", stayA);
    vrbo.import("airbnb", airbnb.calendar());
    expect(vrbo.couldSell(stayA)).toBe(false);
    vrbo.stopImporting("airbnb");
    expect(vrbo.couldSell(stayA)).toBe(true);

    vrbo.import("airbnb", airbnb.calendar());
    vrbo.block("first, by hand", stayA);
    vrbo.stopImporting("airbnb");
    expect(vrbo.couldSell(stayA)).toBe(false);
  });

  it.each(["keeps", "drops"] as const)(
    "stopping our calendar, on a site that %s imports it can't read",
    (whenImportFails) => {
      const { airbnb, vrbo, ours, readBoth, deliver } = pair({ ...PLAIN, whenImportFails });
      airbnb.book("guest", stayA);
      readBoth();
      ours.startSending(vrbo);
      deliver();
      ours.stopSending(vrbo);
      deliver();
      expect(vrbo.couldSell(stayA)).toBe(whenImportFails === "drops");

      vrbo.block("first, by hand", stayA);
      deliver();
      expect(vrbo.couldSell(stayA)).toBe(false);
    },
  );

  it("a booking reaches the other site only while we read and send", () => {
    const { airbnb, vrbo, ours, readBoth, deliver } = pair();
    ours.startSending(vrbo);
    readBoth();
    deliver();
    airbnb.book("guest", stayA);
    deliver(); // We stopped reading Airbnb, but still send.
    expect(vrbo.couldSell(stayA)).toBe(true);
    ours.read(airbnb);
    deliver();
    expect(vrbo.couldSell(stayA)).toBe(false);
  });
});

describe("with random bookings, copies and cancellations", () => {
  const range = fc
    .tuple(fc.nat({ max: 20 }), fc.integer({ min: 1, max: 6 }))
    .map(([from, length]) =>
      dateRange(addDays(TODAY, 2 + from), addDays(TODAY, 2 + from + length)),
    );
  const step = fc.record({
    site: fc.nat({ max: 1 }),
    id: fc.constantFrom("1", "2", "3"),
    range: fc.option(range),
    byHand: fc.boolean(),
    delivered: fc.boolean(),
    renames: fc.boolean(),
  });
  const bad = fc.constantFrom(null, null, "one-bad-event", "half-a-file", "web-page" as const);

  it("nothing opens here without an approval, whatever the sites send", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(step, bad), { minLength: 1, maxLength: 15 }),
        fc.boolean(),
        fc.boolean(),
        (steps, passesOn, renames) => {
          const { airbnb, vrbo, ours, readBoth, deliver } = pair({ ...PLAIN, passesOn, renames });
          ours.startSending(airbnb, vrbo);
          let closed: DateRange[] = [];
          for (const [{ site, id, range: wanted, byHand, delivered }, badText] of steps) {
            const place = site === 0 ? airbnb : vrbo;
            if (wanted && byHand) place.block(id, wanted);
            else if (wanted) place.book(id, wanted);
            else if (byHand) place.unblock(id);
            else place.cancel(id);
            place.badText = badText;
            readBoth();
            if (delivered) deliver();
            const now = unavailableRanges(ours.occupancies(), "p");
            expect(subtractRanges(closed, now)).toEqual([]);
            closed = now;
          }
        },
      ),
      { numRuns: 500 },
    );
  }, 60_000);

  it("after copies are removed, every site still has every booking", () => {
    fc.assert(
      fc.property(
        fc.array(step, { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        (steps, renames) => {
          const { airbnb, vrbo, ours, readBoth, deliver } = pair({ ...PLAIN, renames });
          const sites = [airbnb, vrbo];
          ours.startSending(airbnb, vrbo);
          const real = new Map<string, DateRange>();
          const everyone = () => mergeRanges([...real.values()]);
          const settle = () => {
            for (let i = 0; i < 4; i++) {
              readBoth(() => true);
              deliver();
            }
          };

          for (const { site, id, range: wanted, byHand } of steps) {
            const [place, other] = site === 0 ? [airbnb, vrbo] : [vrbo, airbnb];
            const key = `${place.name}-${id}`;
            if (wanted && !real.has(key) && place.book(id, wanted)) {
              real.set(key, wanted);
              // Some are also copied by hand, before our own calendar arrives.
              if (byHand) other.block(`copy-${key}`, wanted);
            } else if (!wanted && real.delete(key)) {
              place.cancel(id);
              other.unblock(`copy-${key}`);
            }
            settle();
            for (const each of sites) expect(subtractRanges(everyone(), each.closed())).toEqual([]);
          }

          for (const key of real.keys()) for (const each of sites) each.unblock(`copy-${key}`);
          settle();
          for (const each of sites) expect(short(each.closed())).toEqual(short(everyone()));
          expect(ours.taken()).toEqual(short(everyone()));
        },
      ),
      { numRuns: 500 },
    );
  }, 60_000);
});

it("an approval covers the release of one calendar, not the copy's", () => {
  const { airbnb, vrbo, ours, readBoth } = pair();
  airbnb.book("guest", stayA);
  vrbo.block("copy", stayA);
  readBoth();
  airbnb.cancel("guest");
  vrbo.unblock("copy");
  const ids = ours.read(airbnb).awaitingApproval.map((release) => release.id);
  ours.read(vrbo);

  ours.read(vrbo, approveReleases(ids));
  expect(ours.blocks(vrbo)).toHaveLength(1);
  ours.read(airbnb, approveReleases(ids));
  expect(ours.blocks(airbnb)).toEqual([]);
  expect(ours.taken()).toEqual(short([stayA]));
});
