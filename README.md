# Rental Sync

Keeps vacation rental calendars (iCalendar, `.ics`) in step between sites, without ever quietly reopening a night.

> **Status: Phase 5 of 5 started, not released.** It reads feeds, plans changes, reports conflicts and writes calendars for other sites. Real Airbnb and Vrbo calendars are now being read once a day, with the owner's permission, to see how they behave over time; that is not finished, so nothing here depends on it yet. It is not published to npm and not used by any application. See [STATUS.md](STATUS.md).

## The problem

A rental listed on several sites keeps its calendars in step through iCalendar links. That format is simple to read and easy to get dangerously wrong:

- A download that failed and a calendar with no bookings can both look like "no events". Treat the first as the second and every booked night goes back on sale.
- A check-out day is not a booked night. Off by one, and you lose a night or sell it twice.
- 2 a.m. on the 11th in UTC is still the evening of the 10th in Florida.
- A site that gives its events new IDs can look like every booking was cancelled and remade.
- Two sites that import each other's calendars can keep a cancelled stay alive for ever.

Rental Sync follows one rule: **new nights are blocked at once, but a night is reopened only when your code approves that exact release.**

## What works today

- Reads calendars from a link, safely, or from any text you give it
- Blocks new nights, and proposes releases for your approval
- Reports conflicts between sites and with your own stays
- Writes a calendar for each other site, with dates only, and stops loops between sites
- Retries, keeps history, and says when a calendar has gone stale
- Stores everything in memory, in SQLite, or in your own database
- `npm run inspect-feed` describes a real calendar on your own machine without printing the link or guest details

[STATUS.md](STATUS.md) lists what is missing, and [what it does not do](#what-it-does-not-do) is below.

## See it work

```bash
npm ci
npm run demo
```

Then open http://localhost:4173. Two made-up booking sites and one house run on the real library. Cancel a booking, break a feed, or let the sites copy each other, and watch what stays blocked.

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

[Architecture and decisions](ARCHITECTURE.md) · [Verification](VERIFICATION.md) · [Changelog](CHANGELOG.md) · [Releasing](RELEASING.md) · [Security](SECURITY.md) · [Roadmap](ROADMAP.md) · [Status](STATUS.md)

MIT licensed. The one runtime dependency, [ical.js](https://github.com/kewisch/ical.js), is under MPL-2.0.
