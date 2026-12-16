# Rental Sync

Reads vacation rental calendars (iCalendar, `.ics`) and works out what changed, without ever quietly reopening a night.

> **Status: Phase 2 of 5, nearly done.** It downloads feeds, plans changes, retries and keeps history. It has not been run against a real Airbnb or Vrbo calendar, and is not published to npm. See [STATUS.md](STATUS.md).

## The problem

A rental listed on several sites keeps its calendars in step through iCalendar links. That format is simple to read and easy to get dangerously wrong:

- A download that failed and a calendar with no bookings can both look like "no events". Treat the first as the second and every booked night goes back on sale.
- A check-out day is not a booked night. Off by one, and you lose a night or sell it twice.
- 2 a.m. on the 11th in UTC is still the evening of the 10th in Florida.
- A site that gives its events new IDs can look like every booking was cancelled and remade.

Rental Sync follows one rule: **new nights are blocked at once, but a night is reopened only when your code approves that exact release.**

## Example

```ts
import { approveReleases, syncSource } from "rental-sync";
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

  // After someone has reviewed them. The feed is read again, and a release that
  // no longer matches what was reviewed is not applied.
  const reviewed = outcome.plan.awaitingApproval.map((release) => release.id);
  await syncSource({ ...request, approveRelease: approveReleases(reviewed) });
}
```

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

`syncSource` joins smaller pure functions that you can also use alone:

| Function | Does |
|---|---|
| `readFeed(text, options)` | Text to claimed nights, plus every problem found |
| `planSync(input)` | Claimed nights and stored blocks to a list of changes |
| `findConflicts(occupancies)` | Nights claimed more than once at a property |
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

`verify` runs lint, type checks, tests with coverage, and installs the packed package into an empty project. Never commit a real calendar or feed link: the link is a password to the calendar. Git ignores `.ics` files outside `test/fixtures` and everything in `private/`.

## More

[Architecture and decisions](ARCHITECTURE.md) · [Verification](VERIFICATION.md) · [Roadmap](ROADMAP.md) · [Status](STATUS.md)

MIT licensed. The one runtime dependency, [ical.js](https://github.com/kewisch/ical.js), is under MPL-2.0.
