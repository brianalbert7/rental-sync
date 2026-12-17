import { describe, expect, it } from "vitest";
import { readFeed } from "../src/index.js";
import { calendar, codes, event, fixture, NEW_YORK, nights, read, short, stay } from "./helpers.js";

describe("a valid all-day feed", () => {
  it("gives each event's nights, check-out day excluded", () => {
    const reading = read(fixture("all-day-feed.ics"));
    expect(reading.status).toBe("complete");
    expect(reading.issues).toEqual([]);
    expect(reading.claims.map((claim) => [claim.key, ...short(claim.ranges)])).toEqual([
      ["uid:stay-1@marketplace.example", "2027-06-10/2027-06-15"],
      ["uid:stay-2@marketplace.example", "2027-06-15/2027-06-18"],
    ]);
  });

  it("keeps nothing about the guest", () => {
    const kept = JSON.stringify(read(fixture("all-day-feed.ics")));
    expect(kept).not.toMatch(/Pat|phone|0000|Reserved/);
  });

  it("is the same in any time zone", () => {
    const zones = ["Pacific/Auckland", "Pacific/Honolulu", "UTC"];
    const results = zones.map((propertyTimeZone) =>
      JSON.stringify(read(fixture("all-day-feed.ics"), { propertyTimeZone })),
    );
    expect(new Set(results).size).toBe(1);
  });

  it("reads LF line endings, lower case and a byte order mark", () => {
    const text = calendar(stay("a", "2027-06-10", "2027-06-12"));
    expect(nights(text.replaceAll("\r\n", "\n"))).toEqual(["2027-06-10/2027-06-12"]);
    expect(nights(`﻿${text}`)).toEqual(["2027-06-10/2027-06-12"]);
    expect(nights(text.replaceAll("VEVENT", "vevent"))).toEqual(["2027-06-10/2027-06-12"]);
  });

  it("treats a date with no end as one night", () => {
    expect(nights(calendar(event("UID:a", "DTSTART;VALUE=DATE:20270610")))).toEqual([
      "2027-06-10/2027-06-11",
    ]);
  });

  it("accepts an empty calendar as complete: it is the planner that distrusts it", () => {
    expect(read(calendar())).toMatchObject({ status: "complete", claims: [] });
  });

  it("reads several calendars in one file", () => {
    const text =
      calendar(stay("a", "2027-06-10", "2027-06-12")) +
      calendar(stay("b", "2027-07-10", "2027-07-12"));
    expect(read(text).claims).toHaveLength(2);
  });
});

describe("files that cannot be trusted are rejected whole", () => {
  const good = calendar(stay("a", "2027-06-10", "2027-06-12"));
  it.each([
    ["empty", "", "empty-input"],
    ["blank", " \r\n\r\n", "empty-input"],
    ["a web page", "<!doctype html><title>Sign in</title>", "not-a-calendar"],
    ["JSON", '{"error":"rate limited"}', "not-a-calendar"],
    ["cut short inside an event", fixture("cut-short.ics"), "malformed"],
    ["cut short between events", good.replace("END:VCALENDAR\r\n", ""), "malformed"],
    ["an event closed by the wrong END", good.replace("END:VEVENT", "END:VTODO"), "malformed"],
    ["an event that never ends", good.replace("END:VEVENT\r\n", ""), "malformed"],
    [
      "an event inside another event",
      calendar(
        event("UID:a", "DTSTART;VALUE=DATE:20270704", stay("b", "2027-08-01", "2027-08-03")),
      ),
      "malformed",
    ],
    ["a calendar inside a calendar", calendar(good.trim()), "malformed"],
    [
      "two events run together",
      calendar(
        stay("a", "2027-07-04", "2027-07-06"),
        stay("b", "2027-08-01", "2027-08-03"),
      ).replace("END:VEVENT\r\nBEGIN:VEVENT\r\n", ""),
      "malformed",
    ],
    [
      "two events run together, one without a UID",
      calendar(
        event(
          "DTSTART;VALUE=DATE:20270801",
          "UID:b",
          "DTSTART;VALUE=DATE:20270901",
          "DTEND;VALUE=DATE:20270903",
        ),
        stay("c", "2027-10-01", "2027-10-03"),
      ),
      "malformed",
    ],
    ["text after the calendar", `${good}X-EXTRA:1\r\n`, "malformed"],
    ["a line that is not a property", calendar("Pat Example 555-0100"), "malformed"],
    ["version 1.0", good.replace("VERSION:2.0", "VERSION:1.0"), "unsupported-version"],
    ["another calendar system", calendar("CALSCALE:HEBREW"), "unsupported-calendar-system"],
    ["a cancellation message", calendar("METHOD:CANCEL"), "unsupported-method"],
  ])("%s", (_name, text, code) => {
    const reading = readFeed(text, NEW_YORK);
    expect(reading.status).toBe("rejected");
    expect(codes(reading)).toEqual([code]);
    // Error text must not repeat the feed, which can name guests.
    expect(JSON.stringify(reading)).not.toContain("Pat");
  });

  it("too long", () => {
    expect(codes(readFeed(good, { ...NEW_YORK, maxLength: 50 }))).toEqual(["too-large"]);
  });

  it("stays fast on hostile files of the largest size", () => {
    const size = 2_000_000;
    const hostile = [
      "\n".repeat(size),
      " ".repeat(size),
      `${"\n".repeat(size - 1)}x`,
      `${" ".repeat(size - 1)}x`,
      "BEGIN:VCALENDAR\n".repeat(size / 16),
      `BEGIN:VCALENDAR\n${"\n ".repeat(size / 2 - 20)}`,
      `BEGIN:VCALENDAR\nX:${"a".repeat(size - 100)}\nEND:VCALENDAR`,
    ];
    const started = performance.now();
    for (const text of hostile) readFeed(text, NEW_YORK);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("throws only for a wrong option", () => {
    expect(() => readFeed(good, { propertyTimeZone: "Florida" })).toThrow(RangeError);
  });
});

describe("what is not understood is reported, and makes the reading incomplete", () => {
  const good = stay("good", "2027-08-01", "2027-08-03");

  it("says where a problem is, as far as the dates could be read", () => {
    const where = (...lines: string[]) => {
      const [first] = read(calendar(event("UID:a", ...lines), good)).issues;
      return [first?.starts, first?.ends];
    };
    const start = "DTSTART;VALUE=DATE:20270610";
    expect(where(start, "DTEND;VALUE=DATE:20270612", "RRULE:FREQ=WEEKLY")).toEqual([
      "2027-06-10",
      "2027-06-12",
    ]);
    expect(where(start, "DTEND;VALUE=DATE:20270609")).toEqual(["2027-06-10", "2027-06-09"]);
    expect(where(start, "DTEND;VALUE=DATE:20270631")).toEqual(["2027-06-10", undefined]);
    expect(where("DTSTART;VALUE=DATE:20270231")).toEqual([undefined, undefined]);
    expect(
      where(start, "DTEND;VALUE=DATE:20270612", "STATUS:CONFIRMED", "STATUS:CANCELLED"),
    ).toEqual(["2027-06-10", "2027-06-12"]);
    const repeated = event(
      "UID:a",
      start,
      "STATUS:CONFIRMED",
      "STATUS:CANCELLED",
      "RRULE:FREQ=DAILY",
    );
    // Nothing of such an event is used, so nothing may say that it is.
    expect(codes(read(calendar(repeated, good)))).toEqual(["repeated-property"]);
    const sameDay = event("UID:a", start, "DTEND;VALUE=DATE:20270610", "STATUS:X", "STATUS:Y");
    expect(codes(read(calendar(sameDay, good)))).toEqual(["repeated-property"]);
    const twice = calendar(
      stay("a", "2027-06-10", "2027-06-12"),
      stay("a", "2027-06-20", "2027-06-22"),
    );
    expect(read(twice).issues).toMatchObject([
      { code: "duplicate-uid", starts: "2027-06-20", ends: "2027-06-22" },
    ]);
  });

  it("is rejected when not one event could be used, because it then says nothing", () => {
    const bad = event("UID:a", "DTSTART;VALUE=DATE:20270231");
    const reading = readFeed(calendar(bad, bad), NEW_YORK);
    expect(reading.status).toBe("rejected");
    expect(codes(reading)).toEqual(["invalid-start", "invalid-start", "nothing-understood"]);
    // One usable event is enough, also if all it says is that nights are free.
    const cancelled = stay("b", "2027-08-01", "2027-08-03", "STATUS:CANCELLED");
    expect(read(calendar(bad, cancelled)).status).toBe("incomplete");
    // A calendar with nothing in it is understood: it says nothing is taken.
    expect(read(calendar()).status).toBe("complete");
  });

  const date = "DTSTART;VALUE=DATE:20270610";
  it.each([
    ["no start", ["UID:a"], "missing-start"],
    ["an impossible start", ["UID:a", "DTSTART;VALUE=DATE:20270231"], "invalid-start"],
    ["a start that is not a date", ["UID:a", "DTSTART;VALUE=DATE:soon"], "invalid-start"],
    ["a date not declared as one", ["UID:a", "DTSTART:20270610"], "invalid-start"],
    ["an impossible time", ["UID:a", "DTSTART:20270610T250000Z"], "invalid-start"],
    ["an impossible end", ["UID:a", date, "DTEND;VALUE=DATE:20270631"], "invalid-end"],
    ["an end before the start", ["UID:a", date, "DTEND;VALUE=DATE:20270609"], "end-before-start"],
    [
      "a time that ends before it starts",
      ["UID:a", "DTSTART:20270610T160000Z", "DTEND:20270610T150000Z"],
      "end-before-start",
    ],
    ["a negative duration", ["UID:a", date, "DURATION:-P2D"], "invalid-duration"],
    ["an empty duration", ["UID:a", date, "DURATION:P"], "invalid-duration"],
    ["hours added to a date", ["UID:a", date, "DURATION:PT5H"], "invalid-duration"],
    [
      "an end and a duration",
      ["UID:a", date, "DTEND;VALUE=DATE:20270612", "DURATION:P5D"],
      "end-and-duration",
    ],
    ["two states", ["UID:a", date, "STATUS:CONFIRMED", "STATUS:CANCELLED"], "repeated-property"],
    [
      "a time zone nobody defined",
      ["UID:a", "DTSTART;TZID=Beach Time:20270610T160000"],
      "unknown-time-zone",
    ],
  ])("%s", (_name, lines, code) => {
    const reading = read(calendar(event(...lines), stay("good", "2027-08-01", "2027-08-03")));
    expect(reading.status).toBe("incomplete");
    expect(reading.issues).toMatchObject([{ code, severity: "incomplete", event: 1, uid: "a" }]);
    // The event beside it still counts.
    expect(reading.claims.map((claim) => claim.key)).toEqual(["uid:good"]);
  });

  it.each([
    "RRULE:FREQ=WEEKLY",
    "RDATE;VALUE=DATE:20270701",
    "EXDATE;VALUE=DATE:20270610",
    "RECURRENCE-ID;VALUE=DATE:20270610",
  ])("a repeating event keeps its own dates (%s)", (line) => {
    const reading = read(calendar(stay("a", "2027-06-10", "2027-06-12", line)));
    expect(reading.status).toBe("incomplete");
    expect(codes(reading)).toEqual(["unsupported-recurrence"]);
    expect(short(reading.claims[0]?.ranges ?? [])).toEqual(["2027-06-10/2027-06-12"]);
  });

  it("one cancelled date of a series does not cancel the series", () => {
    const text = calendar(
      stay(
        "a",
        "2027-06-10",
        "2027-06-12",
        "RECURRENCE-ID;VALUE=DATE:20270610",
        "STATUS:CANCELLED",
      ),
      stay("b", "2027-08-01", "2027-08-03"),
    );
    expect(read(text)).toMatchObject({
      status: "incomplete",
      claims: [{ key: "uid:b" }],
      withdrawals: [],
    });
  });

  it.each(["VFREEBUSY", "VAVAILABILITY", "X-BLOCKED"])("a %s section", (name) => {
    const reading = read(calendar(`BEGIN:${name}`, "UID:a", `END:${name}`, good));
    expect(reading.status).toBe("incomplete");
    expect(codes(reading)).toEqual(["unsupported-component"]);
  });

  it("tasks take no time, so they are skipped", () => {
    expect(read(calendar("BEGIN:VTODO", "UID:a", "END:VTODO")).status).toBe("complete");
  });
});

describe("events with times", () => {
  const timed = (start: string, ...rest: string[]) => calendar(event("UID:a", start, ...rest));

  it("counts nights between the arrival and departure days", () => {
    expect(
      nights(
        timed(
          "DTSTART;TZID=America/New_York:20270610T160000",
          "DTEND;TZID=America/New_York:20270613T100000",
        ),
      ),
    ).toEqual(["2027-06-10/2027-06-13"]);
  });

  it("uses the property's day for a UTC time", () => {
    const text = timed("DTSTART:20270611T020000Z", "DTEND:20270613T140000Z");
    // 2 am UTC is still the evening before in New York.
    expect(nights(text)).toEqual(["2027-06-10/2027-06-13"]);
    expect(nights(text, { propertyTimeZone: "UTC" })).toEqual(["2027-06-11/2027-06-13"]);
  });

  it("reads a time without a zone as the property's own", () => {
    const text = timed("DTSTART:20270610T230000", "DTEND:20270612T100000");
    for (const propertyTimeZone of ["Pacific/Auckland", "Pacific/Honolulu"]) {
      expect(nights(text, { propertyTimeZone })).toEqual(["2027-06-10/2027-06-12"]);
    }
  });

  it("uses a time zone defined in the file, in winter and in summer", () => {
    const reading = read(fixture("outlook-time-zone.ics"), {
      propertyTimeZone: "America/New_York",
    });
    expect(reading.status).toBe("complete");
    expect(reading.claims.map((claim) => [claim.key, ...short(claim.ranges)])).toEqual([
      ["uid:summer@desktop.example", "2027-07-10/2027-07-12"],
      ["uid:winter@desktop.example", "2027-01-10/2027-01-12"],
    ]);
    // Seen from a zone an hour away, each start lands on another day only if the
    // file's offset for that season was applied.
    const startsFrom = (propertyTimeZone: string) =>
      read(fixture("outlook-time-zone.ics"), { propertyTimeZone }).claims.map(
        (claim) => claim.ranges[0]?.start,
      );
    expect(startsFrom("America/Chicago")).toEqual(["2027-07-09", "2027-01-10"]);
    expect(startsFrom("America/Halifax")).toEqual(["2027-07-10", "2027-01-11"]);
  });

  it("does not trust a time zone definition with no rules", () => {
    const text = calendar(
      "BEGIN:VTIMEZONE",
      "TZID:Beach Time",
      "END:VTIMEZONE",
      event("UID:a", "DTSTART;TZID=Beach Time:20270610T160000"),
      stay("b", "2027-08-01", "2027-08-03"),
    );
    expect(codes(read(text))).toEqual(["unknown-time-zone"]);
  });

  it.each([
    ["spring", "20270313", "20270315", "2027-03-13/2027-03-15"],
    ["autumn", "20271106", "20271108", "2027-11-06/2027-11-08"],
  ])("keeps its nights across the %s clock change", (_name, start, end, expected) => {
    expect(
      nights(
        timed(
          `DTSTART;TZID=America/New_York:${start}T160000`,
          `DTEND;TZID=America/New_York:${end}T100000`,
        ),
      ),
    ).toEqual([expected]);
  });

  it("tells a day from 24 hours across a clock change", () => {
    const start = "DTSTART;TZID=America/New_York:20270313T233000";
    // Spring: the day of the change has 23 hours, so 24 hours later is 00:30.
    expect(nights(timed(start, "DURATION:P1D"))).toEqual(["2027-03-13/2027-03-14"]);
    expect(nights(timed(start, "DURATION:PT24H"))).toEqual(["2027-03-13/2027-03-15"]);
  });

  it("adds weeks and days to a date", () => {
    expect(nights(timed("DTSTART;VALUE=DATE:20270610", "DURATION:P1W"))).toEqual([
      "2027-06-10/2027-06-17",
    ]);
    expect(nights(timed("DTSTART;VALUE=DATE:20270610", "DURATION:P2D"))).toEqual([
      "2027-06-10/2027-06-12",
    ]);
  });

  it.each([
    ["within one day", ["DTSTART:20270610T140000Z", "DTEND:20270610T160000Z"]],
    ["with no end", ["DTSTART:20270610T140000Z"]],
    ["with equal dates", ["DTSTART;VALUE=DATE:20270610", "DTEND;VALUE=DATE:20270610"]],
  ])("blocks a night and says so for an event %s", (_name, lines) => {
    const text = calendar(event("UID:a", ...lines));
    expect(nights(text)).toEqual(["2027-06-10/2027-06-11"]);
    expect(read(text).status).toBe("complete");
    expect(codes(read(text))).toEqual(["no-night-covered"]);
  });

  it("reads a date paired with a time, and says so", () => {
    const text = timed("DTSTART;VALUE=DATE:20270610", "DTEND:20270612T150000Z");
    expect(nights(text)).toEqual(["2027-06-10/2027-06-12"]);
    expect(codes(read(text))).toEqual(["mixed-date-and-time"]);
  });
});

describe("identity", () => {
  it("collapses exact duplicates", () => {
    const one = stay("a", "2027-06-10", "2027-06-12");
    expect(read(calendar(one, one))).toEqual(read(calendar(one)));
  });

  it("keeps every night of events that share a UID but not dates", () => {
    const reading = read(
      calendar(stay("a", "2027-06-10", "2027-06-12"), stay("a", "2027-07-01", "2027-07-03")),
    );
    expect(reading.claims.map((claim) => short(claim.ranges))).toEqual([
      ["2027-06-10/2027-06-12", "2027-07-01/2027-07-03"],
    ]);
    expect(codes(reading)).toEqual(["duplicate-uid"]);
  });

  it("uses the dates when there is no UID", () => {
    const text = calendar(event("DTSTART;VALUE=DATE:20270610", "DTEND;VALUE=DATE:20270612"));
    expect(read(text).claims[0]?.key).toBe("dates:2027-06-10/2027-06-12");
    expect(codes(read(text))).toEqual(["missing-uid"]);
  });

  it("does not depend on the order of events", () => {
    const a = stay("a", "2027-06-10", "2027-06-12");
    const b = stay("b", "2027-07-10", "2027-07-12");
    expect(read(calendar(a, b)).claims).toEqual(read(calendar(b, a)).claims);
  });
});

describe("status and free events", () => {
  it("does not claim a cancelled event's nights", () => {
    expect(read(calendar(stay("a", "2027-06-10", "2027-06-12", "STATUS:CANCELLED")))).toMatchObject(
      {
        status: "complete",
        claims: [],
        withdrawals: [{ key: "uid:a", reason: "cancelled" }],
      },
    );
  });

  it("keeps the nights when one UID is both cancelled and active", () => {
    const reading = read(
      calendar(
        stay("a", "2027-06-10", "2027-06-12"),
        stay("a", "2027-06-10", "2027-06-12", "STATUS:CANCELLED"),
      ),
    );
    expect(reading.claims).toHaveLength(1);
    expect(reading.withdrawals).toEqual([]);
  });

  it("blocks tentative events", () => {
    expect(nights(calendar(stay("a", "2027-06-10", "2027-06-12", "STATUS:TENTATIVE")))).toEqual([
      "2027-06-10/2027-06-12",
    ]);
  });

  it("keeps an event with an unknown status, and reports it", () => {
    const reading = read(calendar(stay("a", "2027-06-10", "2027-06-12", "STATUS:MAYBE")));
    expect(reading).toMatchObject({ status: "incomplete", claims: [{ key: "uid:a" }] });
  });

  it("blocks free events unless told not to, and says which", () => {
    const text = calendar(stay("a", "2027-06-10", "2027-06-12", "TRANSP:TRANSPARENT"));
    expect(nights(text)).toEqual(["2027-06-10/2027-06-12"]);
    expect(codes(read(text))).toEqual(["free-event-blocked"]);
    const ignored = read(text, { ...NEW_YORK, freeEvents: "ignore" });
    expect(ignored).toMatchObject({
      claims: [],
      withdrawals: [{ key: "uid:a", reason: "marked-free" }],
    });
    expect(codes(ignored)).toEqual(["free-event-ignored"]);
  });
});
