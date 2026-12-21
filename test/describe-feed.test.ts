import { expect, it } from "vitest";
// @ts-expect-error A script, so it has no types.
import { describeFeed } from "../scripts/describe-feed.mjs";
import * as library from "../src/index.js";
import { calendar, event, stay } from "./helpers.js";

const base = { propertyTimeZone: "America/New_York", before: null };
const on = (day: string) => new Date(`${day}T12:00:00Z`);

it("shows nothing that is private in the feed", () => {
  const feed = calendar(
    "X-WR-CALNAME:Pat's house",
    "PAT-EXAMPLE:1",
    event(
      "UID:pat@site.example",
      "SUMMARY:Pat Example",
      "DESCRIPTION:Phone 555-0100 https://site.example/reservation/SECRET",
      "DTSTART;VALUE=DATE:20270610",
      "DTEND;VALUE=DATE:20270614",
    ),
    event("UID:pat2@site.example", "SUMMARY:Reserved", "DTSTART;VALUE=DATE:20270231"),
  );
  const first = describeFeed(library, feed, { ...base, now: on("2027-06-01") });
  const second = describeFeed(library, feed, {
    ...base,
    now: on("2027-06-02"),
    before: first.next,
  });

  const shown = JSON.stringify([first.report, second.report, second.compared]);
  expect(shown).not.toMatch(/pat|555|secret|site\.example|2027/i);
  // What is kept on this machine has dates, but no ID or text.
  // (The phone number is matched whole: a random hex salt contains "555" now and then.)
  expect(JSON.stringify(second.next)).not.toMatch(/pat|555-0100|secret|site\.example/i);

  expect(first.report).toMatchObject({
    status: "incomplete",
    issues: { "invalid-start": 1 },
    events: 1,
    firstNightInDays: 9,
    lastNightInDays: 12,
    longestInNights: 4,
    summaries: { "(something else)": 1, Reserved: 1 },
  });
  expect(second.compared).toMatchObject({ hoursSinceLastRead: 24, same: 1, added: 0 });
});

it("counts how often a block that moves by itself would ask an owner", () => {
  let before = null;
  let compared = null;
  for (const day of [1, 2, 3, 4]) {
    const feed = calendar(stay("window", `2028-06-0${day}`, "2029-06-01"));
    const result: { next: null; compared: null } = describeFeed(library, feed, {
      ...base,
      now: on(`2027-06-0${day}`),
      before,
    });
    before = result.next;
    compared = result.compared;
  }
  expect(compared).toMatchObject({
    sameIdNewDates: 1,
    startsMovedByDays: [1],
    releasesWaitingNow: 1,
    releasesAskedSoFar: 3,
  });
});

it("keeps what it knew when a feed is damaged", () => {
  const good = describeFeed(library, calendar(stay("a", "2027-06-10", "2027-06-12")), {
    ...base,
    now: on("2027-06-01"),
  });
  const bad = describeFeed(library, "<html>", {
    ...base,
    now: on("2027-06-02"),
    before: good.next,
  });
  expect(bad).toEqual({
    report: { status: "rejected", issues: { "not-a-calendar": 1 } },
    next: good.next,
  });
});

it("starts again from a file it does not know", () => {
  const before = { salt: "x", readAt: "2027-06-01T12:00:00Z", events: {} };
  const feed = calendar(stay("a", "2027-06-10", "2027-06-12"));
  const result = describeFeed(library, feed, { ...base, now: on("2027-06-02"), before });
  expect(result.report.events).toBe(1);
  expect(result.compared).toBeUndefined();
});
