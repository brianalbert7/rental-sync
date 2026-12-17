// Describes a real feed without showing anything private, to learn how a platform
// behaves. Copy the feed's link, then run:
//
//   pbpaste | npm run --silent inspect-feed -- airbnb America/New_York
//
// The link is read from standard input so that it stays out of shell history.
// Scrambled event IDs and dates are kept in private/, which git ignores, to
// compare with the next run. They are for this machine only.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import * as library from "../dist/index.js";
import { remoteCalendar } from "../dist/node/fetch.js";
import { describeFeed } from "./describe-feed.mjs";

const [name, propertyTimeZone] = process.argv.slice(2);
if (!/^[a-z0-9-]{1,40}$/.test(name ?? "") || !propertyTimeZone) {
  console.error("Usage: pbpaste | npm run --silent inspect-feed -- <name> <time zone>");
  process.exit(1);
}

let feed;
try {
  feed = await remoteCalendar(await text(process.stdin)).read();
} catch (error) {
  const known = error instanceof library.CalendarUnavailable;
  console.error(known ? { code: error.code, httpStatus: error.httpStatus } : "Unexpected error");
  process.exit(1);
}

const file = new URL(`../private/inspect-${name}.json`, import.meta.url);
const before = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
const { report, compared, next } = describeFeed(library, feed, {
  propertyTimeZone,
  now: new Date(),
  before,
});
console.log(report);
if (compared) console.log("Since the last time:", compared);
if (next) {
  mkdirSync(new URL("../private/", import.meta.url), { recursive: true });
  writeFileSync(file, JSON.stringify(next), { mode: 0o600 });
}
