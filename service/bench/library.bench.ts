/**
 * The library's pure work, timed: reading a calendar and planning what to
 * change, for calendars of 10, 1,000 and 10,000 made-up events. No network,
 * no database. `npm run bench:library` runs it and writes
 * `bench/results/library.json`.
 *
 * Real calendars hold tens of events, rarely hundreds: 10,000 is far past
 * anything a booking site sends, and close to the 2 MB size limit.
 */

import { writeFileSync } from "node:fs";
import { applyPlan, parseCalendarDate, planSync, readFeed } from "rental-sync";
import { expect, it } from "vitest";
import { machine } from "./machine.js";
import { type Timing, time } from "./timing.js";

const ZONE = "America/New_York";
const NOW = new Date("2027-01-01T12:00:00Z");
const TODAY = parseCalendarDate("2027-01-01") as NonNullable<ReturnType<typeof parseCalendarDate>>;

/** `count` made-up stays, two to six nights each, from 2027 on. */
function syntheticCalendar(count: number): string {
  const day = (n: number) =>
    new Date(Date.UTC(2027, 0, 2) + n * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Rental Sync bench//EN"];
  for (let i = 0; i < count; i++) {
    const from = i * 3;
    lines.push(
      "BEGIN:VEVENT",
      `UID:bench-${i}@load.example`,
      "DTSTAMP:20270101T000000Z",
      `DTSTART;VALUE=DATE:${day(from)}`,
      `DTEND;VALUE=DATE:${day(from + 2 + (i % 5))}`,
      "SUMMARY:Reserved",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR", "");
  return lines.join("\r\n");
}

it("times reading and planning calendars of 10, 1,000 and 10,000 events", () => {
  const rows: { events: number; bytes: number; step: string; timing: Timing }[] = [];
  for (const events of [10, 1_000, 10_000]) {
    const text = syntheticCalendar(events);
    const reading = readFeed(text, { propertyTimeZone: ZONE });
    expect(reading.status).toBe("complete");
    const plan = (stored: Parameters<typeof applyPlan>[0]) =>
      planSync({ sourceId: "bench", stored, reading, now: NOW, today: TODAY });
    const stored = applyPlan([], plan([]));
    expect(stored).toHaveLength(events);
    const steps: [string, () => unknown][] = [
      ["read the calendar", () => readFeed(text, { propertyTimeZone: ZONE })],
      ["plan a first read (every block new)", () => plan([])],
      ["plan a read with nothing changed", () => plan(stored)],
      [
        "read and plan, end to end",
        () =>
          planSync({
            sourceId: "bench",
            stored,
            reading: readFeed(text, { propertyTimeZone: ZONE }),
            now: NOW,
            today: TODAY,
          }),
      ],
    ];
    for (const [step, work] of steps)
      rows.push({ events, bytes: text.length, step, timing: time(work) });
  }
  const result = { machine: machine(), rows };
  writeFileSync(
    new URL("./results/library.json", import.meta.url),
    `${JSON.stringify(result, null, 2)}\n`,
  );
  console.log(
    rows
      .map(
        (r) =>
          `${String(r.events).padStart(6)} events  ${r.step.padEnd(38)} median ${r.timing.medianMs} ms  p95 ${r.timing.p95Ms} ms`,
      )
      .join("\n"),
  );
}, 120_000);
