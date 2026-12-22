/** The simulated booking platform the two-way tests use: it must behave like a site, or they prove nothing. */

import { readFeed, writeCalendar } from "rental-sync";
import { describe, expect, it } from "vitest";
import { after, Platform } from "../src/lab/platform.js";

const ours = (start: string, end: string) =>
  writeCalendar([{ start: after(start, 0), end: after(end, 0) }], {
    calendarId: "test-calendar-1",
    now: new Date("2027-01-01T00:00:00Z"),
  });

describe("the simulated platform", () => {
  it("takes a booking only for nights nothing blocks, its own or imported", () => {
    const site = new Platform({ name: "site" });
    expect(site.book("2027-07-01", "2027-07-05").ok).toBe(true);
    expect(site.book("2027-07-04", "2027-07-06")).toEqual({ ok: false, reason: "blocked" });
    // A departure day is free to arrive on.
    expect(site.book("2027-07-05", "2027-07-06").ok).toBe(true);
    expect(site.book("2027-07-08", "2027-07-08")).toEqual({ ok: false, reason: "invalid" });
    site.refresh({ status: 200, body: ours("2027-07-10", "2027-07-12") });
    expect(site.book("2027-07-09", "2027-07-11").ok).toBe(false);
    expect(site.blocked()).toEqual([
      { start: "2027-07-01", end: "2027-07-06" },
      { start: "2027-07-10", end: "2027-07-12" },
    ]);
  });

  it("frees the nights of a cancelled booking at once", () => {
    const site = new Platform({ name: "site" });
    const booked = site.book("2027-07-01", "2027-07-05");
    expect(booked.ok && site.cancel(booked.uid)).toBe(true);
    expect(site.calendar()).not.toContain("BEGIN:VEVENT");
    expect(site.book("2027-07-01", "2027-07-05").ok).toBe(true);
  });

  it("keeps its last import through an error, a cut-off file or junk, and replaces it with a whole one", () => {
    const site = new Platform({ name: "site" });
    site.refresh({ status: 200, body: ours("2027-07-10", "2027-07-12") });
    const whole = ours("2027-08-01", "2027-08-03");
    for (const download of [
      { status: 503 },
      { status: 200, body: whole.slice(0, 60) },
      { status: 200, body: "<html>Sign in</html>" },
    ]) {
      expect(site.refresh(download).kind).toBe("kept");
    }
    expect(site.importedNights()).toEqual([{ start: "2027-07-10", end: "2027-07-12" }]);
    expect(site.refresh({ status: 200, body: whole })).toEqual({ kind: "imported", events: 1 });
    expect(site.importedNights()).toEqual([{ start: "2027-08-01", end: "2027-08-03" }]);
  });

  it("publishes what it imports not at all, under the same IDs, or under its own", () => {
    const sent = ours("2027-07-10", "2027-07-12");
    const uidSent = /^UID:(.+)$/m.exec(sent)?.[1];
    const published = (reExport: "none" | "same-uid" | "new-uid") => {
      const site = new Platform({ name: "site", reExport });
      site.book("2027-07-01", "2027-07-03");
      site.refresh({ status: 200, body: sent });
      const reading = readFeed(site.calendar(), { propertyTimeZone: "UTC" });
      if (reading.status === "rejected") throw new Error("unreadable");
      return reading.claims.map((claim) => claim.key).sort();
    };
    expect(published("none")).toEqual(["uid:stay-1@site.example"]);
    expect(published("same-uid")).toEqual([`uid:${uidSent}`, "uid:stay-1@site.example"].sort());
    expect(published("new-uid")).toEqual([
      "uid:imported-20270710-20270712@site.example",
      "uid:stay-1@site.example",
    ]);
  });

  it("names guests in its calendar only when told to, as some sites do", () => {
    const plain = new Platform({ name: "site" });
    const named = new Platform({ name: "site", guestNames: true });
    for (const site of [plain, named]) site.book("2027-07-01", "2027-07-03", "Avery Example");
    expect(plain.calendar()).not.toContain("Avery");
    expect(named.calendar()).toContain("SUMMARY:Avery Example");
  });
});
