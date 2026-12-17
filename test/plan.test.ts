import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ApproveRelease,
  applyPlan,
  approveReleases,
  type ExternalBlock,
  mergeRanges,
  nightsOf,
  planSync,
  readFeed,
  toCalendarDate,
} from "../src/index.js";
import { calendar, event, fixture, NEW_YORK, short, stay } from "./helpers.js";

const TODAY = "2027-06-01";

/** A source whose feed can be replaced and synced again. */
function source(sourceId = "source-1") {
  let blocks: ExternalBlock[] = [];
  return {
    blocks: () => blocks,
    nights: () => short(mergeRanges(blocks.flatMap((block) => block.ranges))),
    plan(text: string, options: { today?: string; approve?: ApproveRelease } = {}) {
      const today = options.today ?? TODAY;
      return planSync({
        sourceId,
        stored: blocks,
        reading: readFeed(text, NEW_YORK),
        now: new Date(`${today}T12:00:00Z`),
        today: toCalendarDate(today),
        ...(options.approve ? { approveRelease: options.approve } : {}),
      });
    },
    sync(text: string, options: { today?: string; approve?: ApproveRelease } = {}) {
      const plan = this.plan(text, options);
      blocks = applyPlan(blocks, plan);
      return plan;
    },
  };
}

const A = stay("a", "2027-06-10", "2027-06-15");
const B = stay("b", "2027-07-01", "2027-07-05");
const unreadable = event("UID:broken", "DTSTART;VALUE=DATE:20270231");

describe("adding and repeating", () => {
  it("blocks every claimed night once", () => {
    const s = source();
    expect(s.sync(calendar(A, B)).changes.map((change) => change.kind)).toEqual(["add", "add"]);
    expect(s.nights()).toEqual(["2027-06-10/2027-06-15", "2027-07-01/2027-07-05"]);
  });

  it("changes nothing when the same feed is read again, in any order, on a later day", () => {
    const s = source();
    s.sync(calendar(A, B));
    for (const text of [calendar(A, B), calendar(B, A), calendar(A, A, B)]) {
      const plan = s.sync(text, { today: "2027-06-03" });
      expect(plan).toMatchObject({ changes: [], awaitingApproval: [] });
    }
  });
});

describe("changed dates", () => {
  it("blocks new nights at once and holds the old ones for approval", () => {
    const s = source();
    s.sync(calendar(A));
    const plan = s.sync(calendar(stay("a", "2027-06-12", "2027-06-18")));
    expect(plan.changes).toHaveLength(1);
    expect(short(plan.changes[0]?.blocked ?? [])).toEqual(["2027-06-15/2027-06-18"]);
    expect(plan.changes[0]?.released).toEqual([]);
    expect(plan.awaitingApproval).toMatchObject([{ key: "uid:a", reason: "dates-changed" }]);
    expect(short(plan.awaitingApproval[0]?.ranges ?? [])).toEqual(["2027-06-10/2027-06-12"]);
    expect(s.nights()).toEqual(["2027-06-10/2027-06-18"]);
  });

  it("releases exactly the approved nights", () => {
    const s = source();
    s.sync(calendar(A));
    const moved = calendar(stay("a", "2027-06-12", "2027-06-18"));
    const ids = s.sync(moved).awaitingApproval.map((proposal) => proposal.id);
    const plan = s.sync(moved, { approve: approveReleases(ids) });
    expect(short(plan.changes[0]?.released ?? [])).toEqual(["2027-06-10/2027-06-12"]);
    expect(s.nights()).toEqual(["2027-06-12/2027-06-18"]);
    expect(s.sync(moved)).toMatchObject({ changes: [], awaitingApproval: [] });
  });
});

describe("removed events", () => {
  it("stay blocked, are proposed once, and keep their first date", () => {
    const s = source();
    s.sync(calendar(A, B));
    const first = s.sync(calendar(B), { today: "2027-06-02" });
    expect(first.awaitingApproval).toMatchObject([
      { key: "uid:a", reason: "missing", wholeFeedVanished: false },
    ]);
    const later = s.sync(calendar(B), { today: "2027-06-05" });
    expect(later.changes).toEqual([]);
    expect(later.awaitingApproval[0]?.since).toBe("2027-06-02T12:00:00.000Z");
    expect(s.nights()).toEqual(["2027-06-10/2027-06-15", "2027-07-01/2027-07-05"]);
  });

  it("are removed once approved", () => {
    const s = source();
    s.sync(calendar(A, B));
    const ids = s.plan(calendar(B)).awaitingApproval.map((proposal) => proposal.id);
    const plan = s.sync(calendar(B), { approve: approveReleases(ids) });
    expect(plan.changes.map((change) => change.kind)).toEqual(["remove"]);
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:b"]);
  });

  it("stop waiting when the event comes back", () => {
    const s = source();
    s.sync(calendar(A, B));
    s.sync(calendar(B));
    expect(s.sync(calendar(A, B)).awaitingApproval).toEqual([]);
    expect(s.blocks().every((block) => block.pendingRelease === null)).toBe(true);
  });

  it("give the reason when the feed cancels them", () => {
    const s = source();
    s.sync(calendar(A, B));
    const cancelled = stay("a", "2027-06-10", "2027-06-15", "STATUS:CANCELLED");
    expect(s.sync(calendar(cancelled, B)).awaitingApproval).toMatchObject([
      { reason: "cancelled" },
    ]);
    expect(s.nights()).toContain("2027-06-10/2027-06-15");
  });

  it("are flagged when everything vanished at once, even after new events arrive", () => {
    const s = source();
    s.sync(calendar(A, B));
    expect(s.sync(calendar()).awaitingApproval.map((p) => p.wholeFeedVanished)).toEqual([
      true,
      true,
    ]);
    const other = calendar(stay("c", "2027-08-01", "2027-08-05"));
    s.sync(other);
    expect(s.sync(other).awaitingApproval.map((p) => p.wholeFeedVanished)).toEqual([true, true]);
  });

  it("need a new approval if the rest of the feed vanished since the review", () => {
    const s = source();
    s.sync(calendar(A, B));
    const reviewed = s.sync(calendar(B)).awaitingApproval;
    expect(reviewed.map((proposal) => proposal.wholeFeedVanished)).toEqual([false]);
    const approve = approveReleases(reviewed.map((proposal) => proposal.id));
    const plan = s.sync(calendar(), { approve, today: "2027-06-02" });
    expect(plan.awaitingApproval.map((p) => p.wholeFeedVanished)).toEqual([true, true]);
    expect(s.nights()).toContain("2027-06-10/2027-06-15");
  });

  it("need a new approval if only the nights changed since the review", () => {
    const s = source();
    s.sync(calendar(A));
    const reviewed = s.plan(calendar(stay("a", "2027-06-12", "2027-06-15"))).awaitingApproval;
    const approve = approveReleases(reviewed.map((proposal) => proposal.id));
    s.sync(calendar(stay("a", "2027-06-14", "2027-06-15")), { approve });
    expect(s.nights()).toEqual(["2027-06-10/2027-06-15"]);
  });

  it("need a new approval if the nights or the reason changed since the review", () => {
    const s = source();
    s.sync(calendar(A, B));
    const ids = s.plan(calendar(B)).awaitingApproval.map((proposal) => proposal.id);
    const moved = calendar(stay("a", "2027-06-14", "2027-06-20"), B);
    expect(s.sync(moved, { approve: approveReleases(ids) }).awaitingApproval).toHaveLength(1);
    expect(s.nights()).toContain("2027-06-10/2027-06-20");
  });
});

describe("nights that have passed", () => {
  it("are not proposed for release: feeds drop old events", () => {
    const s = source();
    s.sync(calendar(A, B));
    const plan = s.sync(calendar(B), { today: "2027-06-15" });
    expect(plan).toMatchObject({ changes: [], awaitingApproval: [] });
  });

  it("leave only the rest of a current stay to decide", () => {
    const s = source();
    s.sync(calendar(A, B));
    const text = calendar(B);
    const plan = s.sync(text, { today: "2027-06-12", approve: () => true });
    expect(short(plan.changes[0]?.released ?? [])).toEqual(["2027-06-12/2027-06-15"]);
    expect(s.nights()).toContain("2027-06-10/2027-06-12");
  });
});

describe("feeds that failed or were only partly understood", () => {
  it.each([
    ["empty", ""],
    ["an error page", "<html>Too many requests</html>"],
    ["cut short", fixture("cut-short.ics")],
  ])("%s: changes nothing, even if every release is approved", (_name, text) => {
    const s = source();
    s.sync(calendar(A, B));
    const before = s.blocks();
    const plan = s.sync(text, { approve: () => true });
    expect(plan).toMatchObject({ changes: [], awaitingApproval: [], releasesWithheld: true });
    expect(s.blocks()).toEqual(before);
  });

  it("incomplete: adds what it understood and releases nothing, even if approved", () => {
    const s = source();
    s.sync(calendar(A));
    const plan = s.sync(calendar(unreadable, B), { approve: () => true });
    expect(plan).toMatchObject({ awaitingApproval: [], releasesWithheld: true });
    expect(s.nights()).toEqual(["2027-06-10/2027-06-15", "2027-07-01/2027-07-05"]);
  });

  it("incomplete: does not pile up events that get new IDs at every read", () => {
    const s = source();
    for (let i = 0; i < 50; i++) {
      s.sync(
        calendar(
          unreadable,
          stay(`a${i}`, "2027-06-10", "2027-06-15"),
          stay(`b${i}`, "2027-07-01", "2027-07-05"),
        ),
      );
    }
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:a0", "uid:b0"]);
    // One more night than before is new, so the event is kept with all its nights.
    s.sync(calendar(unreadable, stay("c", "2027-06-12", "2027-06-16")));
    expect(s.nights()).toEqual(["2027-06-10/2027-06-16", "2027-07-01/2027-07-05"]);
    // A complete read puts the current IDs in place and opens nothing.
    const plan = s.sync(calendar(stay("z", "2027-06-10", "2027-06-16"), B));
    expect(plan.awaitingApproval).toEqual([]);
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:b", "uid:z"]);
  });

  it("incomplete: keeps two events of one read apart, so that their clash is seen", () => {
    const s = source();
    const twin = (id: string) => stay(id, "2027-06-10", "2027-06-15");
    s.sync(calendar(unreadable, twin("a"), twin("b")));
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:a", "uid:b"]);
    // Both old events are still there, so this is a third one, not a new name.
    s.sync(calendar(unreadable, twin("a"), twin("b"), twin("c")));
    expect(s.blocks()).toHaveLength(3);
  });

  it("incomplete: an approval from before cannot open nights that were claimed again", () => {
    const s = source();
    s.sync(calendar(A, B));
    const [seen] = s.sync(calendar(B)).awaitingApproval;
    for (let i = 0; i < 20; i++) {
      s.sync(calendar(unreadable, B, stay(`again${i}`, "2027-06-10", "2027-06-15")));
    }
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:a", "uid:again0", "uid:b"]);
    const plan = s.sync(calendar(B), { approve: approveReleases([seen?.id ?? ""]) });
    expect(plan.awaitingApproval).toMatchObject([{ key: "uid:again0" }]);
    expect(s.nights()).toContain("2027-06-10/2027-06-15");
  });

  it("incomplete: an approval from before cannot open nights if some of them came back", () => {
    const s = source();
    s.sync(calendar(A, B));
    const [seen] = s.sync(calendar(B)).awaitingApproval;
    s.sync(calendar(unreadable, B, stay("a", "2027-06-10", "2027-06-12")));
    expect(short(s.blocks()[0]?.pendingRelease?.ranges ?? [])).toEqual(["2027-06-12/2027-06-15"]);
    const later = { today: "2027-06-02", approve: approveReleases([seen?.id ?? ""]) };
    const [asked] = s.sync(calendar(B), later).awaitingApproval;
    expect(short(asked?.ranges ?? [])).toEqual(["2027-06-10/2027-06-15"]);
    expect(asked?.id).not.toBe(seen?.id);
    expect(s.nights()).toContain("2027-06-10/2027-06-15");
  });

  it("incomplete: leaves a waiting release as it was", () => {
    const s = source();
    s.sync(calendar(A, B));
    s.sync(calendar(B));
    const before = s.blocks();
    s.sync(calendar(unreadable, B), { today: "2027-06-04" });
    expect(s.blocks()).toEqual(before);
  });
});

describe("a feed that renames its events", () => {
  it("moves the nights to the new event without opening any", () => {
    const s = source();
    s.sync(calendar(A, B));
    const renamed = calendar(
      stay("x", "2027-06-10", "2027-06-15"),
      stay("y", "2027-07-01", "2027-07-05"),
    );
    const plan = s.sync(renamed);
    expect(plan.awaitingApproval).toEqual([]);
    expect(s.blocks().map((block) => block.key)).toEqual(["uid:x", "uid:y"]);
    expect(s.nights()).toEqual(["2027-06-10/2027-06-15", "2027-07-01/2027-07-05"]);
  });

  it("holds the nights the new event does not cover", () => {
    const s = source();
    s.sync(calendar(A, B));
    const plan = s.sync(calendar(stay("x", "2027-06-10", "2027-06-13"), B));
    expect(short(plan.awaitingApproval[0]?.ranges ?? [])).toEqual(["2027-06-13/2027-06-15"]);
    expect(s.nights()).toContain("2027-06-10/2027-06-15");
  });
});

it("an approval from before cannot open a night that came back in a complete read", () => {
  const s = source();
  const until = (end: string) => calendar(stay("a", "2027-06-10", end));
  s.sync(until("2027-06-15"));
  const [seen] = s.sync(until("2027-06-12")).awaitingApproval;
  // The night of the 12th comes back. The others wait on, and that is still the same question.
  const [still] = s.sync(until("2027-06-13"), { today: "2027-06-02" }).awaitingApproval;
  expect(still?.since).toBe(seen?.since);
  // It leaves again: a new question.
  const approve = approveReleases([seen?.id ?? ""]);
  const [asked] = s.sync(until("2027-06-12"), { today: "2027-06-03", approve }).awaitingApproval;
  expect(short(asked?.ranges ?? [])).toEqual(["2027-06-12/2027-06-15"]);
  expect(s.nights()).toEqual(["2027-06-10/2027-06-15"]);
});

describe("sources are independent", () => {
  it("keeps the same UID from two sources apart", () => {
    const [one, two] = [source("one"), source("two")];
    one.sync(calendar(A));
    two.sync(calendar(A));
    one.sync(calendar(), { approve: () => true });
    expect(one.nights()).toEqual([]);
    expect(two.nights()).toEqual(["2027-06-10/2027-06-15"]);
  });

  it("refuses another source's blocks, and duplicate ones", () => {
    const one = source("one");
    one.sync(calendar(A));
    const base = {
      reading: readFeed(calendar(), NEW_YORK),
      now: new Date("2027-06-01T12:00:00Z"),
      today: toCalendarDate(TODAY),
    };
    expect(() => planSync({ ...base, sourceId: "two", stored: one.blocks() })).toThrow(
      /another source/,
    );
    const twice = [...one.blocks(), ...one.blocks()];
    expect(() => planSync({ ...base, sourceId: "one", stored: twice })).toThrow(/one key/);
  });
});

describe("for any sequence of feeds", () => {
  const eventArb = fc
    .record({
      uid: fc.constantFrom("a", "b", "c", "d", null),
      start: fc.integer({ min: 1, max: 24 }),
      length: fc.integer({ min: 1, max: 6 }),
      status: fc.constantFrom("", "", "STATUS:CANCELLED", "TRANSP:TRANSPARENT"),
    })
    .map(({ uid, start, length, status }) => {
      const day = (n: number) => `2027-06-${String(n).padStart(2, "0")}`;
      const text = stay(uid ?? "", day(start), day(start + length), ...(status ? [status] : []));
      return uid === null ? text.replace("UID:\r\n", "") : text;
    });
  const feedArb = fc.oneof(
    { weight: 6, arbitrary: fc.array(eventArb, { maxLength: 5 }).map((list) => calendar(...list)) },
    {
      weight: 2,
      arbitrary: fc.array(eventArb, { maxLength: 4 }).map((l) => calendar(...l, unreadable)),
    },
    { weight: 1, arbitrary: fc.constantFrom("", "<html></html>", fixture("cut-short.ics")) },
  );
  const sequenceArb = fc.array(
    fc.record({ text: feedArb, skip: fc.nat({ max: 3 }), approve: fc.boolean() }),
    { minLength: 1, maxLength: 8 },
  );
  const asNights = (s: ReturnType<typeof source>) =>
    new Set(s.blocks().flatMap((block) => block.ranges.flatMap(nightsOf)));

  it("claimed nights are always blocked, only approved nights open, and repeating changes nothing", () => {
    fc.assert(
      fc.property(sequenceArb, (steps) => {
        const s = source();
        let dayOfMonth = 1;
        for (const { text, skip, approve } of steps) {
          dayOfMonth += skip;
          const today = `2027-06-${String(dayOfMonth).padStart(2, "0")}`;
          const before = asNights(s);

          const approved = new Set<string>();
          const plan = s.sync(text, {
            today,
            approve: (proposal) => {
              if (approve)
                for (const night of proposal.ranges.flatMap(nightsOf)) approved.add(night);
              return approve;
            },
          });

          const after = asNights(s);
          const reading = readFeed(text, NEW_YORK);
          const claimed =
            reading.status === "rejected"
              ? []
              : reading.claims.flatMap((claim) => claim.ranges.flatMap(nightsOf));
          for (const night of claimed) expect(after).toContain(night);
          for (const night of before.difference(after)) {
            expect(approved).toContain(night);
            expect(night >= today).toBe(true);
            expect(reading.status).toBe("complete");
          }
          if (plan.releasesWithheld) expect(before.difference(after).size).toBe(0);
          expect(s.plan(text, { today }).changes).toEqual([]);
        }
      }),
      { numRuns: 1_000 },
    );
  }, 60_000);

  it("an approval opens no night that was claimed again after the owner saw it", () => {
    // Two events that keep growing, shrinking and swapping nights.
    const spanArb = fc.option(fc.tuple(fc.integer({ min: 20, max: 23 }), fc.nat({ max: 3 })));
    const stepArb = fc.record({
      a: spanArb,
      b: spanArb,
      broken: fc.integer({ min: 0, max: 3 }).map((n) => n === 0),
      answer: fc.option(fc.nat({ max: 3 })),
    });
    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 3, maxLength: 8 }), (steps) => {
        const s = source();
        const shown: { id: string; at: number }[] = [];
        const lastClaimed = new Map<string, number>();
        steps.forEach(({ a, b, broken, answer }, at) => {
          const event = (uid: string, span: [number, number] | null) =>
            span ? [stay(uid, `2027-06-${span[0]}`, `2027-06-${span[0] + span[1] + 1}`)] : [];
          const text = calendar(
            ...event("a", a),
            ...event("b", b),
            B,
            ...(broken ? [unreadable] : []),
          );
          const reading = readFeed(text, NEW_YORK);
          const claims = reading.status === "rejected" ? [] : reading.claims;
          for (const night of claims.flatMap((claim) => claim.ranges).flatMap(nightsOf)) {
            lastClaimed.set(night, at);
          }
          const given = answer === null ? undefined : shown.at(-1 - answer);
          const before = asNights(s);
          const plan = s.sync(text, {
            today: `2027-06-0${at + 1}`,
            approve: approveReleases(given ? [given.id] : []),
          });
          for (const night of before.difference(asNights(s))) {
            expect(lastClaimed.get(night)).toBeLessThanOrEqual(given?.at ?? -1);
          }
          for (const { id } of plan.awaitingApproval) shown.push({ id, at });
        });
      }),
      { numRuns: 3_000 },
    );
    // Fewer runs miss the faults this is for. GitHub's machines need longer for them.
  }, 60_000);
});
