// What can be said about a real feed without showing anything private: counts,
// kinds of problems and numbers of days. No link, event ID, text or date.
import { createHash, randomBytes } from "node:crypto";

const DAY = 86_400_000;
// Texts that platforms use for every booking. Anything else could be a name.
const KNOWN = /^(reserved|blocked|busy|not available|unavailable|airbnb \(not available\))$/i;
// Names the format defines. Others are counted together, in case one is private.
const STANDARD =
  /^(BEGIN|END|VERSION|PRODID|CALSCALE|METHOD|UID|DTSTAMP|DTSTART|DTEND|DURATION|SUMMARY|DESCRIPTION|LOCATION|STATUS|TRANSP|CLASS|CREATED|LAST-MODIFIED|SEQUENCE|URL|RRULE|RDATE|EXDATE|RECURRENCE-ID|TZID|TZOFFSETFROM|TZOFFSETTO|TZNAME)(;(VALUE|TZID))?$/;

const count = (list) =>
  Object.fromEntries([...new Set(list)].sort().map((x) => [x, list.filter((y) => y === x).length]));

/**
 * `library` is Rental Sync itself, so that tests can use it without a build.
 * `before` is what the last call returned as `next`, or null. `next` holds
 * scrambled event IDs and dates: keep it on this machine.
 */
export function describeFeed(library, feed, { propertyTimeZone, now, before: saved }) {
  // A file from an older version of this script has no claims: start again.
  const before = Array.isArray(saved?.claims) ? saved : null;
  const { applyPlan, dayAt, planSync, readFeed } = library;
  const salt = before?.salt ?? randomBytes(16).toString("hex");
  const scramble = (value) =>
    createHash("sha256")
      .update(salt + value)
      .digest("hex")
      .slice(0, 16);

  const raw = readFeed(feed, { propertyTimeZone });
  const issues = count(raw.issues.map((found) => found.code));
  if (raw.status === "rejected") return { report: { status: raw.status, issues }, next: before };

  const reading = {
    ...raw,
    claims: raw.claims.map((claim) => ({ ...claim, key: scramble(claim.key) })),
    withdrawals: raw.withdrawals.map((one) => ({ ...one, key: scramble(one.key) })),
  };
  const today = dayAt(now, propertyTimeZone);
  const daysAhead = (day) => Math.round((Date.parse(day) - Date.parse(today)) / DAY);
  const ranges = reading.claims.flatMap((claim) => claim.ranges);
  const lines = feed.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const properties = lines.flatMap((line) => /^([A-Z-]+(?:;[A-Z-]+)?)[=:;]/i.exec(line)?.[1] ?? []);
  const summaries = lines
    .filter((line) => /^SUMMARY[:;]/i.test(line))
    .map((line) => line.slice(line.indexOf(":") + 1).trim());

  const report = {
    status: reading.status,
    issues,
    events: reading.claims.length,
    eventsAlreadyOver: ranges.filter((range) => range.end <= today).length,
    firstNightInDays: ranges.length ? Math.min(...ranges.map((r) => daysAhead(r.start))) : null,
    lastNightInDays: ranges.length ? Math.max(...ranges.map((r) => daysAhead(r.end))) - 1 : null,
    longestInNights: Math.max(0, ...ranges.map((r) => daysAhead(r.end) - daysAhead(r.start))),
    properties: count(properties.map((name) => (STANDARD.test(name) ? name : "(another name)"))),
    summaries: count(summaries.map((text) => (KNOWN.test(text) ? text : "(something else)"))),
  };

  // What Rental Sync would have done with every read so far.
  const stored = before?.blocks ?? [];
  const plan = planSync({ sourceId: "inspected", stored, reading, now, today });
  const next = {
    salt,
    readAt: now.toISOString(),
    claims: reading.claims,
    blocks: applyPlan(stored, plan),
    releases: [
      ...new Set([
        ...(before?.releases ?? []),
        ...plan.awaitingApproval.map((proposal) => scramble(proposal.id)),
      ]),
    ],
  };
  if (!before) return { report, next };

  const dates = (claim) => JSON.stringify(claim.ranges);
  const old = new Map(before.claims.map((claim) => [claim.key, claim]));
  const current = new Map(reading.claims.map((claim) => [claim.key, claim]));
  const kept = reading.claims.filter((claim) => old.has(claim.key));
  const moved = kept.filter((claim) => dates(claim) !== dates(old.get(claim.key)));
  const gone = before.claims.filter((claim) => !current.has(claim.key));
  const added = reading.claims.filter((claim) => !old.has(claim.key));
  const addedDates = new Set(added.map(dates));
  const compared = {
    hoursSinceLastRead: Math.round((now.getTime() - Date.parse(before.readAt)) / 3_600_000),
    same: kept.length - moved.length,
    sameIdNewDates: moved.length,
    // A block that moves by itself shows here as a few nights, day after day.
    startsMovedByDays: moved.map((claim) =>
      Math.round(
        (Date.parse(claim.ranges[0].start) - Date.parse(old.get(claim.key).ranges[0].start)) / DAY,
      ),
    ),
    sameDatesNewId: gone.filter((claim) => addedDates.has(dates(claim))).length,
    gone: gone.length,
    added: added.length,
    releasesWaitingNow: plan.awaitingApproval.length,
    releasesAskedSoFar: next.releases.length,
  };
  return { report, compared, next };
}
