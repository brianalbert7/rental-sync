/** Whole round trips over HTTPS between our side and made-up booking sites. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveReleases,
  type DateRange,
  dateRange,
  MemoryBlockStore,
  occupancyOf,
  outboundRanges,
  type SyncOutcome,
  type SyncRequest,
  syncSource,
  toCalendarDate,
  writeCalendar,
} from "../src/index.js";
import { NEW_YORK, short } from "./helpers.js";
import { type BadText, type Habits, PLAIN, Platform } from "./platform.js";
import { CalendarServer, type Trouble } from "./platform-server.js";

const NOW = new Date("2027-06-01T10:00:00Z");
const booked = dateRange("2027-07-01", "2027-07-05");
const later = dateRange("2027-08-01", "2027-08-03");

// Longer than one download may take, so a slow download is what gets reported.
vi.setConfig({ testTimeout: 30_000 });

let server: CalendarServer;
let store: MemoryBlockStore;
let airbnb: Platform;
let vrbo: Platform;

beforeAll(async () => {
  server = await CalendarServer.start();
}, 60_000);
afterAll(() => server.close());
beforeEach(() => setUp());

function setUp(habits: Habits = PLAIN) {
  server.trouble.clear();
  server.fetches.clear();
  store = new MemoryBlockStore();
  [airbnb, vrbo] = [new Platform("airbnb", habits), new Platform("vrbo", habits)];
  for (const site of [airbnb, vrbo]) server.publish(site.name, () => site.calendar());
}

async function sync(site: Platform, more: Partial<SyncRequest> = {}): Promise<SyncOutcome> {
  return syncSource({
    ...NEW_YORK,
    sourceId: site.name,
    input: server.input(site.name, {
      // Short only where no answer will come. A slow machine must not fail the others.
      timeoutMs: server.trouble.get(site.name) === "no-answer" ? 500 : 10_000,
    }),
    store,
    now: () => NOW,
    ...more,
  });
}

async function held(site: Platform): Promise<string[]> {
  return short((await store.load(site.name)).blocks.flatMap((block) => block.ranges));
}

/** Publishes what we would send to a site, then lets the site read it over the network. */
async function send(to: Platform): Promise<readonly DateRange[]> {
  const blocks = await Promise.all([airbnb, vrbo].map((site) => store.load(site.name)));
  const nights = outboundRanges(
    blocks.flatMap((stored) => stored.blocks.map((block) => occupancyOf(block, "p"))),
    { propertyId: "p", destination: to.name, today: toCalendarDate("2027-06-01") },
  );
  const name = `ours-for-${to.name}`;
  server.publish(name, () => writeCalendar(nights, { calendarId: name, now: NOW }));
  to.import("ours", await server.fetch(name));
  return nights;
}

describe("a booking travels from one site to the other", () => {
  it("and its nights open there again only after an approved release", async () => {
    expect(airbnb.book("guest", booked)).toBe(true);
    expect(await sync(airbnb)).toMatchObject({ status: "saved" });
    await sync(vrbo);
    await send(vrbo);
    expect(vrbo.book("too late", booked)).toBe(false);

    airbnb.cancel("guest");
    const waiting = await sync(airbnb);
    await send(vrbo);
    expect(vrbo.couldSell(booked)).toBe(false);

    const ids = "plan" in waiting ? waiting.plan.awaitingApproval.map((each) => each.id) : [];
    expect(ids).toHaveLength(1);
    await sync(airbnb, { approveRelease: approveReleases(ids) });
    await send(vrbo);
    expect(vrbo.book("now", booked)).toBe(true);
  });

  it("but two guests can book in the gap before it arrives, which is then a conflict", async () => {
    expect(airbnb.book("one", booked)).toBe(true);
    expect(vrbo.book("two", booked)).toBe(true);
    await sync(airbnb);
    await sync(vrbo);
    expect([await held(airbnb), await held(vrbo)]).toEqual([short([booked]), short([booked])]);
  });

  it("is never sent back to its own site", async () => {
    airbnb.book("guest", booked);
    await sync(airbnb);
    expect(await send(airbnb)).toEqual([]);
  });

  it("and comes back under the site's own ID if it passes things on", async () => {
    setUp({ ...PLAIN, passesOn: true });
    airbnb.book("guest", booked);
    await sync(airbnb);
    await send(vrbo);
    await sync(vrbo);
    expect(await held(vrbo)).toEqual(short([booked]));
  });

  it("survives a site that gives every event a new ID at each read", async () => {
    setUp({ ...PLAIN, renames: true });
    airbnb.book("guest", booked);
    for (let i = 0; i < 5; i++) {
      const outcome = await sync(airbnb);
      expect("plan" in outcome && outcome.plan.awaitingApproval).toEqual([]);
    }
    expect((await store.load("airbnb")).blocks).toHaveLength(1);
    expect(await held(airbnb)).toEqual(short([booked]));
  });
});

describe("trouble on the way opens nothing, even with everything approved", () => {
  const troubles: [Trouble, object][] = [
    ["no-answer", { code: "timeout" }],
    ["server-error", { code: "http-status", httpStatus: 503, retryable: true }],
    ["not-found", { code: "http-status", httpStatus: 404, retryable: false }],
    ["redirect-without-encryption", { code: "invalid-url" }],
    ["redirect-to-private-address", { code: "address-not-allowed" }],
    ["too-large", { code: "too-large" }],
    ["connection-lost", { code: "cut-short" }],
  ];

  it.each(troubles)("%s", async (trouble, failure) => {
    airbnb.book("guest", booked);
    await sync(airbnb);
    airbnb.cancel("guest");
    airbnb.book("next", later);
    server.trouble.set("airbnb", trouble);
    const outcome = await sync(airbnb, { approveRelease: () => true });
    expect(outcome).toMatchObject({ status: "unavailable", failure });
    expect(await held(airbnb)).toEqual(short([booked]));

    server.trouble.delete("airbnb");
    await sync(airbnb);
    expect((await held(airbnb)).sort()).toEqual(short([booked, later]));
  });

  const texts: [BadText, string][] = [
    ["web-page", "rejected"],
    ["half-a-file", "rejected"],
    ["no-readable-dates", "rejected"],
    ["one-bad-event", "incomplete"],
  ];

  it.each(texts)("%s", async (badText, status) => {
    airbnb.book("guest", booked);
    await sync(airbnb);
    airbnb.cancel("guest");
    airbnb.book("next", later);
    airbnb.badText = badText;
    const outcome = await sync(airbnb, { approveRelease: () => true });
    expect("reading" in outcome ? outcome.reading.status : outcome.status).toBe(status);
    // A partly read calendar still adds what it could read.
    const added = status === "incomplete" ? [later] : [];
    expect((await held(airbnb)).sort()).toEqual(short([booked, ...added]));
  });

  it("empty-calendar, which looks sound, is only a warning on the release", async () => {
    airbnb.book("guest", booked);
    await sync(airbnb);
    airbnb.badText = "empty-calendar";
    const outcome = await sync(airbnb);
    expect("plan" in outcome && outcome.plan.awaitingApproval).toMatchObject([
      { wholeFeedVanished: true },
    ]);
    expect(await held(airbnb)).toEqual(short([booked]));
  });
});

describe("a site that can't read our calendar", () => {
  it.each(["keeps", "drops"] as const)("%s the nights it had", async (whenImportFails) => {
    setUp({ ...PLAIN, whenImportFails });
    airbnb.book("guest", booked);
    await sync(airbnb);
    await send(vrbo);
    server.trouble.set("ours-for-vrbo", "server-error");
    vrbo.import("ours", await server.fetch("ours-for-vrbo"));
    expect(vrbo.couldSell(booked)).toBe(whenImportFails === "drops");
    expect(server.fetches.get("ours-for-vrbo")).toBe(2);
  });
});
