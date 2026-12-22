# Rental Sync

[![CI](https://github.com/brianalbert7/rental-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/brianalbert7/rental-sync/actions/workflows/ci.yml)
[![Service](https://github.com/brianalbert7/rental-sync/actions/workflows/service.yml/badge.svg)](https://github.com/brianalbert7/rental-sync/actions/workflows/service.yml)
[![Lab](https://github.com/brianalbert7/rental-sync/actions/workflows/lab.yml/badge.svg)](https://github.com/brianalbert7/rental-sync/actions/workflows/lab.yml)

Keeps vacation rental calendars (iCalendar, `.ics`) in step between booking sites, without ever quietly reopening a booked night.

**A TypeScript library and a reference backend service** (Fastify, PostgreSQL, Docker) for integrating with systems you do not control: feeds that fail, lie with `200 OK`, arrive cut short, copy each other and are refreshed on each site's own schedule.

| Read | For |
|---|---|
| [Case study](docs/CASE_STUDY.md) | The problem, the design decisions, how it was tested, and what it does not do (10 min) |
| [Guided demo](https://brianalbert7.github.io/projects/rental-sync/demo/) | Six situations, side by side with a naive sync, in the browser (2 min) |
| [Demo script](docs/DEMO_SCRIPT.md) | A 2-minute walkthrough, and a 7-minute live one on the Docker lab |
| [Code guide](docs/CODE_GUIDE.md) | A map of the code, one sync traced through it, and hands-on exercises |

> **What is real and what is simulated.** Every result below comes from synthetic calendars: a made-up booking site in Docker and simulated platforms in tests. The service has **never been deployed** and has **no users**. The library is public and tested but **not published to npm** or used in production. Real Airbnb and Vrbo calendars are being observed, read-only, with the owner's permission, to check the assumptions; that is not finished. See [STATUS.md](STATUS.md).

## The rule

**New nights are blocked at once. A night is reopened only when a person approves that exact release.**

Reopening a booked night causes a double booking; holding a free night costs one night and is visible. So no automatic path can do the first, and every failure mode ends in "nothing changes" or "a person decides". One opt-in exception concerns what is *sent* to other sites, never what is held here: a booking that looks like a re-exported copy is held but not passed on ([proposal 0001](service/proposals/0001-real-booking-verdict.md) describes when that can be wrong).

![One sync, and where it stops when something is wrong](docs/images/sync-pipeline.svg)

## Architecture

![Architecture: booking sites, workers, API, the pure library, Postgres, operator, Prometheus](docs/images/architecture.svg)

- **A pure core.** Every decision is a function of values, with no clock, network or database, so it runs the same in tests, a browser demo, SQLite and Postgres.
- **A Postgres job queue** (`FOR UPDATE SKIP LOCKED`, 60 s leases, fencing tokens, backoff with jitter) instead of a broker: the load is a few reads a second, and each job commits with the data it changes. ([how a job lives](docs/images/job-lifecycle.svg))
- **A REST API** with OpenAPI 3.1 generated from its schemas, RFC 9457 errors, idempotency keys, cursor pagination and hashed tokens.
- **Operations:** structured logs with secrets removed, Prometheus metrics, liveness and readiness probes, a Grafana dashboard, alert rules, checksummed migrations, and encrypted calendar links with key rotation.

## Verified results (synthetic)

| Check | Result | Evidence |
|---|---|---|
| Library tests, Node 22 and 24 | 389 pass | [CI](https://github.com/brianalbert7/rental-sync/actions/workflows/ci.yml) |
| Service tests against real Postgres 17 | 306 pass, including a randomized search for a way to open a night | [Service](https://github.com/brianalbert7/rental-sync/actions/workflows/service.yml) |
| Two-way sync with two simulated platforms | 25 tests: cancellations, overlaps, delayed refreshes, outages on both sides, private links | [two-way.test.ts](service/test/two-way.test.ts) |
| Full Docker stack, end to end | 19 checks, including a scan of every container's logs for secrets | [Lab](https://github.com/brianalbert7/rental-sync/actions/workflows/lab.yml) |
| 18 kinds of calendar fault, up to 200 calendars each | **0 nights opened**; back to normal 0.5 to 1.8 s after each fault ended (laptop; 0.7 to 2.5 s on GitHub's runner) | [BENCHMARKS.md](service/BENCHMARKS.md#faults) |
| Postgres stopped for 60 s mid-run | **0 of 23,282 saved attempts lost**; API ready 0.5 s after Postgres started, first read about 2 s after that | [BENCHMARKS.md](service/BENCHMARKS.md#the-database-stopped-and-a-worker-killed) |
| A worker killed with `SIGKILL` | 0 attempts lost; its jobs taken back after their 60 s lease | same |
| 5,000 calendars, all due at once | Read in 29 s with 1 worker, 11 s with 4 (M2 Pro laptop); 43 s and 26 s on GitHub's 4-core runner | [BENCHMARKS.md](service/BENCHMARKS.md#the-lab-under-load) |

Measured on one laptop and one CI runner, with generated calendars of five stays each. They show the safety rule holding under failure and that speed is not the limit; they say nothing about real booking sites' behaviour or production scale.

![Grafana dashboard during and after a simulated outage](docs/images/grafana.png)

*The lab's Grafana dashboard, 12:58 to 13:16 UTC, while the demo scenarios ran: at 13:08 the city loft's Booking.com calendar answers 503 (orange, 4 consecutive failures) and its Airbnb calendar fails too (blue, 3), then both recover. Nights held (top right) stay unchanged throughout. Synthetic data.*

## Two-way sync, in the lab

Each booking site gets its own calendar from the service, at a secret link, holding the nights every *other* site has sold. Run it yourself (Docker needed; the first build takes a few minutes):

```bash
cd service
docker compose up --build --wait
docker compose run --rm demo two-way
```

```text
Each listing now imports the nights the other sites hold:

  beach-house-airbnb   2026-12-31 to 2027-01-03, 2027-01-06 to 2027-01-08, 2027-01-16 to 2027-01-21
  beach-house-vrbo     2026-12-25 to 2026-12-29, 2027-01-05 to 2027-01-09, 2027-01-31 to 2027-02-04
  city-loft-airbnb     2027-01-01 to 2027-01-04
  city-loft-booking    2026-12-24 to 2026-12-27

A guest on Vrbo tried nights sold on Airbnb: refused.
```

The made-up bookings are placed relative to today, so your dates will differ.

What the made-up Vrbo downloads (one event shown; served with `Cache-Control: no-store`): dates only, no guest, site or reason, and an event ID that stays the same between downloads.

```text
BEGIN:VEVENT
UID:20261225-20261229.32ab4fcf-96f3-4ff4-901c-3cc4ca6632f7@rental-sync
DTSTAMP:20261222T131102Z
DTSTART;VALUE=DATE:20261225
DTEND;VALUE=DATE:20261229
SUMMARY:Not available
TRANSP:OPAQUE
END:VEVENT
```

![Two-way sync and the three loop guards](docs/images/two-way.svg)

If the service cannot be sure of the nights (the database is down, or a calendar has never been read), it answers `503 Retry-After` rather than an empty file, which a site would read as "everything is free". The API is documented at http://127.0.0.1:3000/docs while the lab runs ([screenshot](docs/images/api-docs.png)). More in [service/README.md](service/README.md) and [LAB.md](service/LAB.md).

## Simulated here, needed for production

| Area | In this repository | Production would also need |
|---|---|---|
| Booking sites | A made-up site and simulated platforms that copy real behaviours | The real-feed observations finished; each site's refresh and re-export behaviour confirmed |
| Deployment | Docker Compose on one machine | Managed Postgres, TLS, secrets management, backups: listed in [DEPLOYMENT.md](service/DEPLOYMENT.md), none done |
| Users | API tokens: a configured list, all equal, with no per-person identity | User accounts, per-owner isolation, an approval screen |
| Upgrades | Stop, migrate, start | Rolling releases: a documented gap |
| Copies vs real bookings | A timing heuristic, opt-in per site | A per-booking override: [proposal 0001](service/proposals/0001-real-booking-verdict.md), not built |

## What works today (the library)

- Reads calendars from a link, safely, or from any text you give it
- Blocks new nights, and proposes releases for your approval
- Reports conflicts between sites and with your own stays
- Writes a calendar for each other site, with dates only, and stops loops between sites
- Retries, keeps history, and says when a calendar has gone stale
- Stores everything in memory, in SQLite, or in your own database
- `npm run inspect-feed` describes a real calendar on your own machine without printing the link or guest details

[STATUS.md](STATUS.md) lists what is missing, and [what it does not do](#what-it-does-not-do) is below.

### See the library work

```bash
npm ci
npm run showcase   # the guided demo
npm run demo       # a free-play sandbox
```

Then open http://localhost:4173. Two made-up booking sites and one house run on the real library.

### Why this is hard

- A download that failed and a calendar with no bookings can both look like "no events". Treat the first as the second and every booked night goes back on sale.
- A check-out day is not a booked night. Off by one, and you lose a night or sell it twice.
- 2 a.m. on the 11th in UTC is still the evening of the 10th in Florida.
- A site that gives its events new IDs can look like every booking was cancelled and remade.
- Two sites that import each other's calendars can keep a cancelled stay alive for ever.

## Install

It is not on npm yet. To use it now, run `npm pack` here and install the `.tgz` file in your project, as [RELEASING.md](RELEASING.md#using-it-without-npm) describes.

## Example

```ts
import { syncSource } from "rental-sync";
import { remoteCalendar } from "rental-sync/fetch";
import { SqliteStore } from "rental-sync/sqlite";

const store = new SqliteStore("calendars.db"); // or your own database
const request = {
  sourceId: "beach-house/airbnb",
  propertyTimeZone: "America/New_York",
  input: remoteCalendar(feedLink), // the link is a password: keep it secret
  store,
};

const outcome = await syncSource(request);

if (outcome.status === "saved" || outcome.status === "unchanged") {
  for (const release of outcome.plan.awaitingApproval) {
    console.log(release.reason, release.ranges, "missing since", release.since);
  }
}
```

Show those releases to a person, and keep the `id` of each one they approve. Then:

```ts
import { approveReleases } from "rental-sync";

await syncSource({ ...request, approveRelease: approveReleases(approvedIds) });
```

The feed is read again, and a release that no longer matches what was approved is not applied. Do not pass every `id` along by itself: that skips the check that keeps a booked night from being sold.

Set `preview: true` to see the plan without saving anything.

### On a schedule

Call `syncDue` every few minutes from cron or any other scheduler. It reads only the sources whose time has come, retries failures more and more slowly, and records what happened.

```ts
import { freshness, syncDue } from "rental-sync";

const HOUR = 60 * 60 * 1000;
const results = await syncDue([{ ...request, everyMs: HOUR }], { history: store });

// "current", "incomplete", "stale" or "never-read"
freshness(await store.state("beach-house/airbnb"), new Date(), 6 * HOUR);
```

### Sending your calendar to other sites

Give each site its **own** calendar. It holds your nights and the other sites' nights, but never that site's own.

```ts
import { dayAt, type Occupancy, occupancyOf, outboundRanges, writeCalendar } from "rental-sync";

const propertyId = "beach-house";
const { blocks } = await store.load("beach-house/airbnb"); // and each other source
const occupancies: Occupancy[] = [
  ...blocks.map((block) => occupancyOf(block, propertyId)),
  ...yourStays.map(({ id, nights }) => ({ id, propertyId, sourceId: null, ranges: [nights] })),
];

const today = dayAt(new Date(), "America/New_York");
const ranges = outboundRanges(occupancies, { propertyId, destination: "beach-house/vrbo", today });
const text = writeCalendar(ranges, { calendarId: "beach-house-vrbo", now: new Date() });
```

The file holds dates and "Not available", nothing else. When you serve it:

- Use a long random link that ends in `.ics`. Airbnb requires that ending.
- If your data cannot be read, answer with an error, never an empty calendar. The site may take "empty" to mean "all free".
- Keep each `calendarId` for good. It is part of the event IDs and can be seen by the site, so it must not be a secret.

### Stopping loops

Pass two more options to `syncSource` or `syncDue`:

```ts
await syncSource({
  ...request,
  ownCalendarIds: ["beach-house-airbnb", "beach-house-vrbo"],
  // Only for a site that puts imported nights into its own calendar under new IDs.
  echoes: { sent: async () => nightsWeSendTo("beach-house/airbnb") },
});
```

The first skips our own events when they come back. The second marks blocks that are probably copies of ours: they still block, but are not passed on. It is a guess, with a cost described in [decision 18](ARCHITECTURE.md#18-copies-under-new-ids-are-marked-not-ignored). With `syncDue`, also pass `concurrency: 1`, so that each read sees the result of the one before. And do not connect two sites directly to each other as well as through Rental Sync.

### The parts

`syncSource` joins smaller pure functions that you can also use alone:

| Function | Does |
|---|---|
| `readFeed(text, options)` | Text to claimed nights, plus every problem found |
| `planSync(input)` | Claimed nights and stored blocks to a list of changes |
| `findConflicts(occupancies)` | Nights claimed more than once at a property |
| `reportConflicts(occupancies, options)` | The same, from today on, with a sentence for a person |
| `unavailableRanges(occupancies, propertyId)` | Nights taken by anything at all |

## What it does with trouble

| The feed is | Result |
|---|---|
| Unreachable, too slow, too large, empty, cut short, a web page, or malformed | Nothing changes |
| Partly understood (repeating events, unknown time zone, impossible date…) | What was understood is blocked, the rest is reported, nothing is released |
| Valid, with an event missing, cancelled or moved | New nights are blocked; old nights stay blocked and wait for approval |
| Valid, but everything vanished | As above, and marked `wholeFeedVanished` |

## What it does not do

- **It cannot prevent double bookings.** Sites refresh calendars on their own schedule, often hours apart. Two guests can book the same night in between.
- **It is not real-time.**
- **It does not know what is a booking.** Feeds also contain owner blocks and preparation days. An event means "unavailable", nothing more.
- **It cannot always tell a copy from a real booking.** See [decision 18](ARCHITECTURE.md#18-copies-under-new-ids-are-marked-not-ignored). Both are reported.
- **It does not know that two events are the same stay.** A booking on one site and an owner's hand-made copy on another are two blocks, and each keeps its nights until its own release is approved. Leave `echoes` off while you copy by hand: it can mark the real booking as the copy.
- **It cannot break a loop it is not part of.** Two sites that import each other directly, and both pass on what they import, keep a cancelled stay closed by themselves. Only removing a link ends it.
- **It does not serve web pages or run by itself.** Your application supplies the timer, the links and the approval screen.
- **It does not expand repeating events.** They are reported, and stop releases, but only the first dates are blocked.
- **It keeps no guest details.** Names, summaries and descriptions are never returned or put in error messages. An event's ID is kept, because identity depends on it.

## Downloading safely

A link typed in by a user can point a server at its own private network. `rental-sync/fetch` allows only HTTPS on the standard port, checks every address at the moment it connects, checks again at each redirect, and limits time, size and redirects. Errors never contain the link. `allowHost` narrows it to the sites you expect.

It connects directly and ignores proxy settings.

## Development

Needs Node 22.14 or newer.

```bash
npm ci
npm run verify
```

`verify` runs lint, type checks, tests with coverage (including a made-up booking site served over local HTTPS, which books, blocks, imports, copies and fails like a real one), builds the demo, compares the public API with `api.txt`, compiles the examples above, installs the packed package into an empty project, and looks for private data. Never commit a real calendar or feed link: the link is a password to the calendar. Git ignores `.ics` files outside `test/fixtures` and everything in `private/`.

## More

[Case study](docs/CASE_STUDY.md) · [Code guide](docs/CODE_GUIDE.md) · [Demo script](docs/DEMO_SCRIPT.md) · [Service](service/README.md) · [Architecture and decisions](ARCHITECTURE.md) · [Verification](VERIFICATION.md) · [Changelog](CHANGELOG.md) · [Releasing](RELEASING.md) · [Security](SECURITY.md) · [Roadmap](ROADMAP.md) · [Status](STATUS.md)

MIT licensed. The one runtime dependency, [ical.js](https://github.com/kewisch/ical.js), is under MPL-2.0.
