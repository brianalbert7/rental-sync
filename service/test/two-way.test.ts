/**
 * Milestone 7: calendar sync in both directions, with two simulated booking
 * platforms. The service reads each platform's calendar over HTTPS (the lab's
 * real reader), and each platform imports the calendar the service publishes
 * for it, through the real API route, only when the test says it refreshes.
 * So a test decides how late every site is, and in which order things happen.
 *
 * What must hold, whatever happens: a site is never sent its own nights; a
 * night leaves another site's calendar only after a person approves; an
 * outage, ours or a site's, never empties a calendar; the published files
 * hold dates and nothing else; and no link or guest leaves the service.
 */

import { afterEach, describe, expect, it } from "vitest";
import { createPool } from "../src/db/pool.js";
import { Worker } from "../src/jobs/worker.js";
import { withDuplicates } from "../src/lab/faults.js";
import { Platform, type ReExport } from "../src/lab/platform.js";
import { NOW, NY, startApi } from "./support/api.js";
import { expectNothingSensitive } from "./support/exposure.js";
import { faultSite } from "./support/fault-site.js";
import { proxyTo } from "./support/proxy.js";

const workers: Worker[] = [];
/** Every test's exposure check, run after it whatever it was about. */
const checks: (() => void)[] = [];
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop(500)));
  for (const check of checks.splice(0)) check();
});

/** Every property line a published calendar may have. Anything else is a leak. */
const ALLOWED =
  /^(BEGIN|END|VERSION|PRODID|CALSCALE|METHOD|UID|DTSTAMP|TRANSP):|^(DTSTART|DTEND);VALUE=DATE:\d{8}$|^SUMMARY:Not available$/;

interface Setup {
  /** What each site does with what it imports. */
  readonly airbnb?: ReExport;
  readonly vrbo?: ReExport;
  /** The service is told Vrbo copies imports under new IDs. */
  readonly vrboCopies?: boolean;
  /** Serve the API through a proxy the test can cut, as a database outage. */
  readonly proxy?: boolean;
}

async function twoSites(setup: Setup = {}) {
  let clock = NOW;
  const now = () => clock;
  let proxy: Awaited<ReturnType<typeof proxyTo>> | null = null;
  const api = await startApi({
    now,
    ...(setup.proxy
      ? {
          pool: async (url: string) => {
            proxy = await proxyTo(url);
            return createPool(proxy.url, { max: 4 });
          },
        }
      : {}),
  });
  const site = await faultSite();
  const platforms = {
    airbnb: new Platform({ name: "airbnb", reExport: setup.airbnb ?? "none" }),
    // Names the guest in every summary, as some sites do. All made up.
    vrbo: new Platform({ name: "vrbo", reExport: setup.vrbo ?? "none", guestNames: true }),
  };
  type Name = keyof typeof platforms;
  const names = Object.keys(platforms) as Name[];

  for (const name of names) {
    const made = await api.call("POST", "/v1/properties/beach/sources", {
      body: {
        name,
        timeZone: NY,
        link: site.link(`beach-${name}`),
        ...(name === "vrbo" && setup.vrboCopies ? { copiesImports: true } : {}),
      },
    });
    expect(made.statusCode).toBe(201);
    site.calendar(`beach-${name}`, platforms[name].calendar());
  }
  /** The secret path of each site's calendar: never logged, so kept to check. */
  const paths = {} as Record<Name, string>;
  for (const name of names) {
    const made = await api.call("POST", "/v1/properties/beach/calendars", {
      body: { destination: name },
    });
    expect(made.statusCode).toBe(201);
    paths[name] = made.json().path;
  }

  const worker = new Worker({
    pool: api.pool,
    keys: api.keys,
    store: api.store,
    inputFor: site.reader(1_500),
    pollMs: 20,
    now,
  });
  workers.push(worker);

  /** The service reads these sites now, in this order: each sees what its site publishes now. */
  async function sync(...which: Name[]) {
    for (const name of which.length > 0 ? which : names) {
      site.calendar(`beach-${name}`, platforms[name].calendar());
      const queued = await api.call("POST", `/v1/properties/beach/sources/${name}/sync-requests`);
      expect(queued.statusCode).toBe(202);
      await worker.runOnce();
    }
  }
  /** What the service publishes for a site now. */
  const feed = (name: Name) => api.call("GET", paths[name], { as: null });
  /** The site downloads its calendar from the service, as it would every few hours. */
  async function refresh(...which: Name[]) {
    for (const name of which.length > 0 ? which : names) {
      const response = await feed(name);
      platforms[name].refresh({
        status: response.statusCode,
        ...(response.statusCode === 200 ? { body: response.body } : {}),
      });
    }
  }
  /** One whole turn: the service reads every site, then every site refreshes. */
  async function round() {
    await sync();
    await refresh();
  }
  async function releases(name: Name) {
    const listed = await api.call("GET", `/v1/properties/beach/sources/${name}/releases`);
    return listed.json().items as { id: string; nights: { start: string; end: string }[] }[];
  }
  /** A person approves every release waiting for this site, and the worker carries it out. */
  async function approveAll(name: Name) {
    for (const release of await releases(name)) {
      const approved = await api.call(
        "POST",
        `/v1/properties/beach/sources/${name}/releases/${release.id}/approvals`,
      );
      expect(approved.statusCode).toBe(202);
    }
    await worker.runOnce();
  }
  /**
   * Checks that no calendar link or guest name reached any log line. Runs after
   * every test; a test may also call it at a point of interest.
   */
  const checkExposure = () => {
    const guests = [...platforms.vrbo.bookings, ...platforms.airbnb.bookings].map((b) => b.guest);
    const secrets = [...Object.values(paths), ...guests.filter((g) => g !== "Guest Example")];
    const tokens = Object.values(paths).map((p) => p.slice("/calendars/".length, -4));
    expectNothingSensitive(api.logs(), [...secrets, ...tokens]);
  };
  checks.push(checkExposure);

  const conflicts = async () =>
    (await api.call("GET", "/v1/properties/beach/conflicts")).json().items as {
      likelyCopy: boolean;
    }[];

  return {
    api,
    site,
    worker,
    ...platforms,
    paths,
    sync,
    feed,
    refresh,
    round,
    releases,
    approveAll,
    conflicts,
    proxy: () => proxy,
    later: (ms: number) => {
      clock = new Date(clock.getTime() + ms);
    },
    checkExposure,
  };
}

/** Every event's UID in a published calendar. */
const uids = (text: string) => [...text.matchAll(/^UID:(.+)$/gm)].map((m) => m[1]);
const nightsIn = (text: string) =>
  [...text.matchAll(/^DTSTART;VALUE=DATE:(\d{8})\r?\nDTEND;VALUE=DATE:(\d{8})$/gm)].map(
    (m) => `${m[1]}-${m[2]}`,
  );

function expectDatesOnly(text: string) {
  const lines = text.split("\r\n").filter(Boolean);
  expect(lines.filter((line) => !ALLOWED.test(line))).toEqual([]);
}

describe("calendars in both directions", { timeout: 60_000 }, () => {
  it("carries a booking from one site to the other, and never back to where it came from", async () => {
    const s = await twoSites();
    expect(s.airbnb.book("2027-07-01", "2027-07-05").ok).toBe(true);
    expect(s.vrbo.book("2027-07-10", "2027-07-12", "Avery Example").ok).toBe(true);
    await s.round();

    // Each site now has the other's nights, and only those.
    expect(s.vrbo.importedNights()).toEqual([{ start: "2027-07-01", end: "2027-07-05" }]);
    expect(s.airbnb.importedNights()).toEqual([{ start: "2027-07-10", end: "2027-07-12" }]);
    // So a guest cannot book them there.
    expect(s.vrbo.book("2027-07-02", "2027-07-04")).toEqual({ ok: false, reason: "blocked" });
    expect(s.airbnb.book("2027-07-11", "2027-07-13")).toEqual({ ok: false, reason: "blocked" });
    expect(s.airbnb.book("2027-07-05", "2027-07-10").ok).toBe(true);

    const toAirbnb = await s.feed("airbnb");
    expect(toAirbnb.statusCode).toBe(200);
    expect(toAirbnb.headers["content-type"]).toBe("text/calendar; charset=utf-8");
    expect(toAirbnb.headers["cache-control"]).toBe("no-store");
    expect(nightsIn(toAirbnb.body)).toEqual(["20270710-20270712"]);
    expectDatesOnly(toAirbnb.body);
    expect(toAirbnb.body).not.toContain("Avery");
    s.checkExposure();
  });

  it("keeps event IDs the same between downloads and days, and changes only what changed", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    s.airbnb.book("2027-08-01", "2027-08-03");
    await s.sync();
    const first = (await s.feed("vrbo")).body;
    s.later(26 * 3_600_000);
    const second = (await s.feed("vrbo")).body;
    expect(uids(second)).toEqual(uids(first));
    expect(uids(first)).toHaveLength(2);
    // A stay next to another joins it: that one event is replaced, the other stays.
    s.airbnb.book("2027-07-05", "2027-07-07");
    await s.sync("airbnb");
    const third = (await s.feed("vrbo")).body;
    expect(nightsIn(third)).toEqual(["20270701-20270707", "20270801-20270803"]);
    expect(uids(third)[1]).toBe(uids(first)[1]);
    expect(uids(third)[0]).not.toBe(uids(first)[0]);
  });

  it("keeps a cancelled stay in other sites' calendars until a person approves, then takes it out", async () => {
    const s = await twoSites();
    const booked = s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    expect(booked.ok && s.airbnb.cancel(booked.uid)).toBe(true);
    await s.round();

    // Still blocked on Vrbo: only a person can say the nights are free.
    const [waiting] = await s.releases("airbnb");
    expect(waiting?.nights).toEqual([{ start: "2027-07-01", end: "2027-07-05" }]);
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);
    expect(s.vrbo.book("2027-07-02", "2027-07-03").ok).toBe(false);

    // A made-up approval opens nothing.
    const forged = await s.api.call(
      "POST",
      "/v1/properties/beach/sources/airbnb/releases/rel_AAAAAAAAAAAAAAAAAAAAAA/approvals",
    );
    expect(forged.statusCode).toBe(404);
    await s.worker.runOnce();
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);

    await s.approveAll("airbnb");
    const after = await s.feed("vrbo");
    expect(after.statusCode).toBe(200);
    expect(nightsIn(after.body)).toEqual([]);
    // Empty only because the nights are known to be free, never because of a failure.
    expect(after.body).toContain("BEGIN:VCALENDAR");
    // Vrbo has not refreshed yet: until it does, it still refuses the nights.
    expect(s.vrbo.book("2027-07-02", "2027-07-03").ok).toBe(false);
    await s.refresh("vrbo");
    expect(s.vrbo.book("2027-07-02", "2027-07-03").ok).toBe(true);
    s.checkExposure();
  });

  it("shows overlapping bookings, made before a site caught up, as a conflict, and opens nothing", async () => {
    const s = await twoSites();
    // Both sites take a guest for some of the same nights before either has
    // heard of the other's booking: the delay every iCalendar link has.
    s.airbnb.book("2027-07-01", "2027-07-05");
    s.vrbo.book("2027-07-03", "2027-07-07", "Jordan Sample");
    await s.round();
    await s.round();

    const found = await s.conflicts();
    expect(found).toHaveLength(1);
    expect(found[0]?.likelyCopy).toBe(false);
    // Each site is sent the other's nights, and neither booking is touched.
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270703-20270707"]);
    expect(await s.releases("airbnb")).toEqual([]);
    expect(await s.releases("vrbo")).toEqual([]);
    s.checkExposure();
  });

  it("publishes a stay sent twice as one event, with one ID", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    s.airbnb.book("2027-07-20", "2027-07-22");
    s.site.calendar("beach-airbnb", withDuplicates(s.airbnb.calendar()));
    await s.api.call("POST", "/v1/properties/beach/sources/airbnb/sync-requests");
    await s.worker.runOnce();
    await s.sync("vrbo");
    const body = (await s.feed("vrbo")).body;
    expect(new Set(uids(body)).size).toBe(uids(body).length);
    // The duplicate reused the first stay's ID for other nights, a week later:
    // those nights are held too, which is the safe side.
    expect(nightsIn(body)).toContain("20270701-20270705");
    expect(nightsIn(body)).toContain("20270720-20270722");
  });
});

describe("loops between sites", { timeout: 60_000 }, () => {
  it("skips our own events when a site sends them back under the same IDs", async () => {
    const s = await twoSites({ vrbo: "same-uid" });
    const booked = s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    await s.sync("vrbo");
    // Vrbo now publishes our event back to us: recognised, and not held again.
    expect(s.vrbo.calendar()).toContain("@rental-sync");
    expect((await s.api.store.load("beach/vrbo")).blocks).toEqual([]);

    expect(booked.ok && s.airbnb.cancel(booked.uid)).toBe(true);
    await s.round();
    await s.approveAll("airbnb");
    await s.round();
    // Free on both sites, and nothing left for anyone to approve.
    expect(s.vrbo.book("2027-07-01", "2027-07-05").ok).toBe(true);
    expect(await s.releases("vrbo")).toEqual([]);
  });

  it("frees a cancelled stay on the site it came from once approved, when the other site copies it under new IDs", async () => {
    const s = await twoSites({ vrbo: "new-uid", vrboCopies: true });
    const booked = s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    await s.round();
    // Vrbo's copy is held, and marked: a likely copy, not sent to Airbnb.
    expect((await s.api.store.load("beach/vrbo")).blocks).toHaveLength(1);
    expect((await s.conflicts()).map((c) => c.likelyCopy)).toEqual([true]);
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual([]);

    expect(booked.ok && s.airbnb.cancel(booked.uid)).toBe(true);
    await s.round();
    await s.approveAll("airbnb");
    await s.refresh();
    // Both sites can sell the nights again as soon as they refresh: the copy
    // was never sent to Airbnb, and Vrbo no longer imports the stay.
    expect(s.airbnb.importedNights()).toEqual([]);
    expect(s.vrbo.importedNights()).toEqual([]);
    expect(s.airbnb.book("2027-07-01", "2027-07-05").ok).toBe(true);
    // The service still holds Vrbo's copy, sent nowhere, until a person frees it.
    await s.sync("vrbo");
    expect(await s.releases("vrbo")).toHaveLength(1);
    s.checkExposure();
  });

  it("without being told, keeps the cancelled stay alive through the other site's copy, until a person frees that too", async () => {
    // The same as above with the protection off: what `copiesImports` is for.
    const s = await twoSites({ vrbo: "new-uid" });
    const booked = s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    await s.round();
    expect((await s.conflicts()).map((c) => c.likelyCopy)).toEqual([false]);
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270701-20270705"]);

    expect(booked.ok && s.airbnb.cancel(booked.uid)).toBe(true);
    await s.round();
    await s.approveAll("airbnb");
    await s.round();
    // Airbnb is still sent Vrbo's copy of its own cancelled stay.
    expect(s.airbnb.book("2027-07-01", "2027-07-05").ok).toBe(false);
    await s.sync("vrbo");
    // Vrbo stopped showing it, so it waits for a person, like any release.
    expect(await s.releases("vrbo")).toHaveLength(1);
    await s.approveAll("vrbo");
    await s.refresh();
    expect(s.airbnb.book("2027-07-01", "2027-07-05").ok).toBe(true);
  });
});

describe("outages", { timeout: 60_000 }, () => {
  it("keeps sending a site's nights while that site is down", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    s.site.fault("beach-airbnb", { kind: "status", status: 503 });
    const booked = s.airbnb.bookings[0];
    if (booked) s.airbnb.cancel(booked.uid);
    await s.api.call("POST", "/v1/properties/beach/sources/airbnb/sync-requests");
    await s.worker.runOnce();
    await s.refresh("vrbo");
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);
    expect(s.vrbo.book("2027-07-02", "2027-07-03").ok).toBe(false);
  });

  it("answers 503, never an empty calendar, while its database is away, and the site keeps its last copy", async () => {
    const s = await twoSites({ proxy: true });
    s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    s.proxy()?.cut();
    const down = await s.feed("vrbo");
    expect(down.statusCode).toBe(503);
    expect(down.headers["retry-after"]).toBe("300");
    expect(down.body).not.toContain("VCALENDAR");
    expect(down.json().code).toBe("calendar-unavailable");
    await s.refresh("vrbo");
    expect(s.vrbo.refreshes.at(-1)).toEqual({ kind: "kept", why: "status" });
    expect(s.vrbo.book("2027-07-02", "2027-07-03").ok).toBe(false);
    s.proxy()?.restore();
    const back = await s.feed("vrbo");
    expect(back.statusCode).toBe(200);
    expect(nightsIn(back.body)).toEqual(["20270701-20270705"]);
  });

  it("answers 503 while a calendar that belongs in it has never been read", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    // Vrbo's site has been down since it was added, so it was never read.
    s.site.fault("beach-vrbo", { kind: "status", status: 503 });
    await s.sync("airbnb");
    // The calendar for a third site cannot be complete without it.
    const other = await s.api.call("POST", "/v1/properties/beach/calendars", {
      body: { destination: null },
    });
    const waiting = await s.api.call("GET", other.json().path, { as: null });
    expect(waiting.statusCode).toBe(503);
    expect(waiting.json().code).toBe("calendar-unavailable");
    // Vrbo's own calendar does not need Vrbo: it is never sent Vrbo's nights.
    expect((await s.feed("vrbo")).statusCode).toBe(200);
    s.site.fault("beach-vrbo", { kind: "none" });
    await s.sync("vrbo");
    const ready = await s.api.call("GET", other.json().path, { as: null });
    expect(ready.statusCode).toBe(200);
    expect(nightsIn(ready.body)).toEqual(["20270701-20270705"]);
  });

  it("keeps a site's last good copy when our calendar arrives cut short", async () => {
    const vrbo = new Platform({ name: "vrbo" });
    vrbo.refresh({
      status: 200,
      body: "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a@x\r\nDTSTART;VALUE=DATE:20270701\r\nDTEND;VALUE=DATE:20270705\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    });
    expect(vrbo.refresh({ status: 200, body: "BEGIN:VCALENDAR\r\nBEGIN:VEV" })).toEqual({
      kind: "kept",
      why: "unreadable",
    });
    expect(vrbo.importedNights()).toEqual([{ start: "2027-07-01", end: "2027-07-05" }]);
  });
});

describe("the secret links", { timeout: 60_000 }, () => {
  it("stops a replaced or stopped link at once, with the answer an unknown one gets", async () => {
    const s = await twoSites();
    await s.round();
    const [listed] = (await s.api.call("GET", "/v1/properties/beach/calendars")).json().items;
    const unknown = await s.api.call("GET", `/calendars/rsc_${"A".repeat(43)}.ics`, { as: null });
    expect(unknown.statusCode).toBe(404);

    const before = (await s.feed("airbnb")).body;
    const replaced = await s.api.call("POST", `/v1/properties/beach/calendars/${listed.id}/link`);
    expect(replaced.statusCode).toBe(200);
    expect(replaced.headers["cache-control"]).toBe("no-store");
    const old = await s.feed("airbnb");
    expect(old.statusCode).toBe(404);
    expect(old.body).toBe(unknown.body);
    const fresh = await s.api.call("GET", replaced.json().path, { as: null });
    // Same calendar ID, so the site sees the same events under the new link.
    expect(uids(fresh.body)).toEqual(uids(before));
    expect(replaced.json().calendar.calendarId).toBe(listed.calendarId);

    const stopped = await s.api.call("DELETE", `/v1/properties/beach/calendars/${listed.id}`);
    expect(stopped.statusCode).toBe(204);
    expect((await s.api.call("GET", replaced.json().path, { as: null })).statusCode).toBe(404);
    const shown = (await s.api.call("GET", `/v1/properties/beach/calendars/${listed.id}`)).json();
    expect(shown.revokedAt).not.toBeNull();
    // A stopped calendar is not replaced: make a new one.
    const again = await s.api.call("POST", `/v1/properties/beach/calendars/${listed.id}/link`);
    expect(again.statusCode).toBe(404);
    s.checkExposure();
  });

  it("stores only a hash of each link, never shows it again, and never replays it", async () => {
    const s = await twoSites();
    const rows = await s.api.pool.query(
      "select row_to_json(o)::text as row from outbound_calendars o",
    );
    const stored = rows.rows.map((r) => r.row).join("\n");
    for (const path of Object.values(s.paths)) {
      expect(stored).not.toContain(path.slice("/calendars/".length, -4));
    }
    const listed = await s.api.call("GET", "/v1/properties/beach/calendars");
    expect(listed.body).not.toContain("rsc_");
    const keyed = await s.api.call("POST", "/v1/properties/beach/calendars", {
      body: { destination: null },
      key: "a-retry-key-0001",
    });
    expect(keyed.statusCode).toBe(400);
    expect(keyed.json().code).toBe("idempotency-not-supported");
    const { rows: kept } = await s.api.pool.query(
      "select count(*)::int as n from idempotency_keys where path like '%calendars%'",
    );
    expect(kept[0].n).toBe(0);
  });

  it("refuses a destination that is not this property's, a second calendar for one site, and callers without a token", async () => {
    const s = await twoSites();
    const call = (body: unknown, as?: string | null) =>
      s.api.call("POST", "/v1/properties/beach/calendars", {
        body,
        ...(as === undefined ? {} : { as }),
      });
    expect((await call({ destination: "booking" })).json().code).toBe("destination-unknown");
    expect((await call({ destination: "airbnb" })).json().code).toBe("destination-taken");
    expect((await call({ destination: "airbnb" }, null)).statusCode).toBe(401);
    expect((await call({ destination: "airbnb", label: "x" })).statusCode).toBe(400);
    const other = await s.api.call("POST", "/v1/properties/city/calendars", {
      body: { destination: "airbnb" },
    });
    expect(other.json().code).toBe("destination-unknown");
    const nobody = await s.api.call("POST", "/v1/properties/city/calendars", {
      body: { destination: null },
    });
    expect(nobody.json().code).toBe("property-unknown");
    for (let n = 0; n < 18; n++) expect((await call({ destination: null })).statusCode).toBe(201);
    expect((await call({ destination: null })).json().code).toBe("too-many");
    expect(
      (await s.api.call("GET", "/v1/properties/beach/calendars", { as: null })).statusCode,
    ).toBe(401);
  });

  it("never mixes in a neighbouring property's nights", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    // "beach-2" sorts right next to "beach": a prefix mistake would mix them.
    s.site.calendar(
      "beach2-airbnb",
      new Platform({ name: "airbnb" })
        .calendar()
        .replace(
          "END:VCALENDAR",
          "BEGIN:VEVENT\r\nUID:n@x\r\nDTSTART;VALUE=DATE:20270801\r\nDTEND;VALUE=DATE:20270805\r\nEND:VEVENT\r\nEND:VCALENDAR",
        ),
    );
    await s.api.call("POST", "/v1/properties/beach-2/sources", {
      body: { name: "airbnb", timeZone: NY, link: s.site.link("beach2-airbnb") },
    });
    await s.sync();
    const neighbour = await s.api.call("POST", "/v1/properties/beach-2/calendars", {
      body: { destination: null },
    });
    const theirs = await s.api.call("GET", neighbour.json().path, { as: null });
    expect(nightsIn(theirs.body)).toEqual(["20270801-20270805"]);
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);
  });

  it("gives out exactly as many calendars as the limit allows, however many are asked for at once", async () => {
    const s = await twoSites();
    const asked = await Promise.all(
      Array.from({ length: 30 }, () =>
        s.api.call("POST", "/v1/properties/beach/calendars", { body: { destination: null } }),
      ),
    );
    // Two exist already, one for each site.
    expect(asked.filter((a) => a.statusCode === 201)).toHaveLength(18);
    expect(asked.filter((a) => a.json().code === "too-many")).toHaveLength(12);
  });

  it("refuses to remove a source while a calendar is for it, and keeps a stopped calendar's ID", async () => {
    const s = await twoSites();
    await s.round();
    await s.api.call("PATCH", "/v1/properties/beach/sources/vrbo", { body: { enabled: false } });
    const refused = await s.api.call("DELETE", "/v1/properties/beach/sources/vrbo");
    expect(refused.json().code).toBe("source-has-calendar");
    const [, vrbo] = (await s.api.call("GET", "/v1/properties/beach/calendars")).json().items;
    expect(vrbo.destination).toBe("vrbo");
    await s.api.call("DELETE", `/v1/properties/beach/calendars/${vrbo.id}`);
    expect((await s.api.call("DELETE", "/v1/properties/beach/sources/vrbo")).statusCode).toBe(204);
    const kept = (await s.api.call("GET", `/v1/properties/beach/calendars/${vrbo.id}`)).json();
    expect(kept).toMatchObject({ calendarId: vrbo.calendarId, destination: null });
    expect(kept.revokedAt).not.toBeNull();
  });
});

describe("marks and unknowns that must not hide a booking", { timeout: 60_000 }, () => {
  /**
   * Vrbo is said to copy its imports, but does not. A real Vrbo booking that
   * arrives inside nights we were sending it looks like a copy, and is marked.
   */
  async function wronglyMarked() {
    const s = await twoSites({ vrboCopies: true });
    s.airbnb.book("2027-07-01", "2027-07-05");
    await s.sync("airbnb");
    // Vrbo downloads its calendar, but a guest books before it imports it.
    await s.feed("vrbo");
    expect(s.vrbo.book("2027-07-02", "2027-07-04", "Riley Placeholder").ok).toBe(true);
    await s.sync("vrbo");
    expect((await s.conflicts()).map((c) => c.likelyCopy)).toEqual([true]);
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual([]);
    return s;
  }

  it("publishes a marked booking as soon as its site is no longer said to copy", async () => {
    const s = await wronglyMarked();
    await s.api.call("PATCH", "/v1/properties/beach/sources/vrbo", {
      body: { copiesImports: false },
    });
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270702-20270704"]);
  });

  it("publishes a marked booking while its source is disabled", async () => {
    const s = await wronglyMarked();
    await s.api.call("PATCH", "/v1/properties/beach/sources/vrbo", { body: { enabled: false } });
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270702-20270704"]);
  });

  it("clears a wrong mark after the grace period once the nights are no longer sent", async () => {
    const s = await wronglyMarked();
    // The Airbnb guest cancels, and a person approves: nothing is sent to Vrbo now.
    const [airbnbStay] = s.airbnb.bookings;
    if (airbnbStay) s.airbnb.cancel(airbnbStay.uid);
    await s.sync("airbnb");
    await s.approveAll("airbnb");
    await s.feed("vrbo");
    await s.sync("vrbo");
    // Within the grace period it is still taken for a copy.
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual([]);
    s.later(7 * 3_600_000);
    await s.sync("vrbo");
    expect((await s.api.store.load("beach/vrbo")).blocks.map((b) => b.echo)).toEqual([null]);
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270702-20270704"]);
  });

  it("clears a mark made when the site was said to copy, after the setting is turned off", async () => {
    const s = await wronglyMarked();
    await s.api.call("PATCH", "/v1/properties/beach/sources/vrbo", {
      body: { copiesImports: false },
    });
    // The next read starts the grace period (nothing is counted as sent now);
    // the first read after it clears the mark. Published all along meanwhile.
    await s.sync("vrbo");
    expect(nightsIn((await s.feed("airbnb")).body)).toEqual(["20270702-20270704"]);
    s.later(7 * 3_600_000);
    await s.sync("vrbo");
    expect((await s.api.store.load("beach/vrbo")).blocks.map((b) => b.echo)).toEqual([null]);
  });

  it("answers 503 while a disabled source has never been read", async () => {
    const s = await twoSites();
    await s.round();
    const added = await s.api.call("POST", "/v1/properties/beach/sources", {
      body: { name: "booking", timeZone: NY, link: s.site.link("beach-booking"), enabled: false },
    });
    expect(added.statusCode).toBe(201);
    const waiting = await s.feed("vrbo");
    expect(waiting.statusCode).toBe(503);
    expect(waiting.body).not.toContain("VCALENDAR");
  });

  it("still recognises our events after the calendar they came from was stopped", async () => {
    const s = await twoSites({ vrbo: "same-uid" });
    s.airbnb.book("2027-07-01", "2027-07-05");
    await s.round();
    const [, vrbo] = (await s.api.call("GET", "/v1/properties/beach/calendars")).json().items;
    await s.api.call("DELETE", `/v1/properties/beach/calendars/${vrbo.id}`);
    // Vrbo keeps publishing what it last imported, under our IDs.
    expect(s.vrbo.calendar()).toContain("@rental-sync");
    await s.sync("vrbo");
    expect((await s.api.store.load("beach/vrbo")).blocks).toEqual([]);
  });

  it("keeps a stay until its last night is over in the property's time zone, not in UTC", async () => {
    const s = await twoSites();
    s.airbnb.book("2027-07-01", "2027-07-05");
    await s.sync();
    // 01:00 UTC on 5 July is still the evening of 4 July in New York: the last night.
    s.later(Date.parse("2027-07-05T01:00:00Z") - NOW.getTime());
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual(["20270701-20270705"]);
    // 05:00 UTC is 01:00 on 5 July there: the stay is over.
    s.later(4 * 3_600_000);
    expect(nightsIn((await s.feed("vrbo")).body)).toEqual([]);
  });
});
