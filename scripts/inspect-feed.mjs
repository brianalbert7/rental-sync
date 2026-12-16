// Describes a real feed without showing anything private, to learn how a platform
// behaves. Copy the feed's link, then run:
//
//   pbpaste | npm run --silent inspect-feed -- airbnb America/New_York
//
// The link is read from standard input so that it stays out of shell history.
// Scrambled event IDs and dates are kept in private/, which git ignores, to
// compare with the next run. They are for this machine only.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { CalendarUnavailable, readFeed } from "../dist/index.js";
import { remoteCalendar } from "../dist/node/fetch.js";

const [name, propertyTimeZone] = process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(name ?? "") || !propertyTimeZone) {
  console.error("Usage: pbpaste | npm run --silent inspect-feed -- <name> <time zone>");
  process.exit(1);
}

let feed;
try {
  feed = await remoteCalendar(await text(process.stdin)).read();
} catch (error) {
  const known = error instanceof CalendarUnavailable;
  console.error(known ? { code: error.code, httpStatus: error.httpStatus } : "Unexpected error");
  process.exit(1);
}

const file = new URL(`../private/inspect-${name}.json`, import.meta.url);
const before = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
const salt = before?.salt ?? randomBytes(16).toString("hex");
const scramble = (value) =>
  createHash("sha256")
    .update(salt + value)
    .digest("hex")
    .slice(0, 16);

const reading = readFeed(feed, { propertyTimeZone });
const events = Object.fromEntries(
  (reading.claims ?? []).map(({ key, ranges }) => [scramble(key), ranges]),
);
const lines = feed.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
// Names of properties and parameters only. Values are counted, never printed.
const count = (list) =>
  Object.fromEntries([...new Set(list)].sort().map((x) => [x, list.filter((y) => y === x).length]));
const KNOWN = /^(reserved|blocked|busy|not available|unavailable|airbnb \(not available\))$/i;
const summaries = lines
  .filter((line) => /^SUMMARY[:;]/i.test(line))
  .map((line) => line.slice(line.indexOf(":") + 1).trim())
  .map((summary) => (KNOWN.test(summary) ? summary : "(something else, hidden)"));
const today = new Date().toISOString().slice(0, 10);
const all = Object.values(events).flat();

console.log({
  status: reading.status,
  issues: count(reading.issues.map((found) => found.code)),
  events: Object.keys(events).length,
  eventsAlreadyOver: all.filter((range) => range.end <= today).length,
  properties: count(lines.flatMap((line) => /^([A-Z-]+(?:;[A-Z-]+)?)[=:;]/.exec(line)?.[1] ?? [])),
  summaries: count(summaries),
});

if (before) {
  const [old, now] = [new Map(Object.entries(before.events)), new Map(Object.entries(events))];
  const dates = (ranges) => JSON.stringify(ranges);
  const gone = [...old].filter(([id]) => !now.has(id));
  const added = [...now].filter(([id]) => !old.has(id));
  const addedDates = new Set(added.map(([, ranges]) => dates(ranges)));
  console.log(`Compared with ${before.readAt}:`, {
    same: [...now].filter(([id, ranges]) => old.has(id) && dates(old.get(id)) === dates(ranges))
      .length,
    sameIdNewDates: [...now].filter(([id, r]) => old.has(id) && dates(old.get(id)) !== dates(r))
      .length,
    sameDatesNewId: gone.filter(([, ranges]) => addedDates.has(dates(ranges))).length,
    gone: gone.length,
    added: added.length,
  });
}
if (reading.status !== "rejected") {
  mkdirSync(new URL("../private/", import.meta.url), { recursive: true });
  writeFileSync(file, JSON.stringify({ salt, readAt: new Date().toISOString(), events }), {
    mode: 0o600,
  });
}
