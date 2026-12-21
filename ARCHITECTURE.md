# Architecture

## Shape

```
calendar text ──► parse ──► read ──► plan ──► commit
 (CalendarInput)  grammar   nights   changes   (BlockStore)
                                       ▲
                             stored blocks, approvals
```

| File | Job | Pure |
|---|---|---|
| `src/ical/parse.ts` | Grammar. The only file that knows ical.js | yes |
| `src/ical/read.ts` | Events to nights, identity, and a list of problems | yes |
| `src/plan.ts` | Compares a reading with stored blocks | yes |
| `src/conflicts.ts` | Overlaps across sources and the host's own stays | yes |
| `src/ical/write.ts` | Nights to a calendar for another site | yes |
| `src/dates.ts`, `src/time-zone.ts` | Calendar days, ranges, zones | yes |
| `src/history.ts` | Source state, freshness, how long to wait | yes |
| `src/store.ts` | The storage interface, and in-memory versions | no |
| `src/sync.ts` | Runs the steps in order for one source | no |
| `src/schedule.ts` | Runs the sources that are due | no |
| `src/node/download.ts`, `address.ts` | Secure download (`rental-sync/fetch`) | no |
| `src/node/sqlite.ts` | SQLite storage (`rental-sync/sqlite`) | no |

"Pure" means the same input always gives the same output: no clock, network or database. The decisions that can lose someone money are all in pure functions, so they can be tested with thousands of generated cases in under a second. Everything that can fail for outside reasons (`CalendarInput`, `BlockStore`, the clock) is passed in by the caller. This is *dependency injection*; here it needs no framework, only function arguments.

## Decisions

### 1. Only an approved release reopens a night

Mistakes are not equal. A night blocked by mistake is visible and costs a little. A night opened by mistake costs a guest their holiday. So blocking is automatic and releasing is not.

An event that disappears is weak evidence: the feed may be broken, the link may point at another listing, or the site may only export part of its calendar. The block stays, and a `ReleaseProposal` says why, since when, and which nights.

`approveRelease` is a function, so each host picks its own policy: ask a person, or write a rule.

*Cost:* with no approvals, cancelled nights stay blocked. A host must show the proposals to someone.

*Exception, which opens nothing:* if another event in the same complete feed covers the nights, the old block is dropped without asking. A site that renames its events then settles by itself.

### 2. A feed is complete, incomplete or rejected

"Did it parse?" is not a yes-or-no question.

- **Rejected:** the file cannot be trusted, or not one event in it could be used. Use nothing. This includes an event inside another, or two that have run together: where one event ends is no longer certain, so none of them is.
- **Incomplete:** some of it was not understood. What was understood is blocked, but absence proves nothing, so nothing is released.
- **Complete:** absence means something, though still not proof.

A site that gives its events new IDs at every read would add them all again, every hour, for as long as the feed stays incomplete. So a new event is not stored if events that this read did not show already hold its nights, with the same copy mark and not waiting for a release. All three conditions matter: without the first, two bookings on the same nights would look like one; without the second, a site's own booking could stay hidden from your other sites behind an old copy of yours; without the third, an approval given earlier could open nights that were claimed again since.

*Cost:* on such a site, a second booking for nights that are already held cannot be told from a new ID, and shows up only at the next complete read.

A permanently odd feed, such as one with a repeating event, is therefore always incomplete and never releases anything. That is deliberate. The issues say what to fix.

### 3. Approval is for exact nights

A proposal's `id` contains the source, the event, the reason, the nights and since when they have waited. The last part matters if a booking comes back and disappears again: that is a new question, and an old approval must not answer it. If the feed changes between review and approval, the ids no longer match and nothing is released. This avoids a *time-of-check to time-of-use* bug: approving one thing and applying another.

### 4. Identity is source plus UID

iCalendar gives every event a UID that should stay the same across reads. The key is kept within its source, so two sites can use the same UID without meeting.

- **No UID:** the dates become the identity. If they change, the event looks removed and re-added, which is safe under decision 1.
- **One UID, different dates:** against the standard. All the nights are kept, so a block holds a list of ranges, though nearly always a list of one.

### 5. Dates are text, not `Date` objects

A `Date` is an instant. "Check-in on 10 June" is not an instant, it is a square on a calendar. Turning one into the other needs a time zone, and the server's is the wrong one. All-day events therefore never touch a time zone. Events with times are converted to the *property's* zone, which the host must supply.

Ranges are half-open, `[check-in, check-out)`: a departure and an arrival on one day do not overlap, and the number of nights is a simple subtraction.

### 6. Nights, when the calendar is unclear

| Case | Choice |
|---|---|
| Event within one day | Its night is blocked, with a notice |
| Marked free (`TRANSP:TRANSPARENT`) | Blocked, with a notice. `freeEvents: "ignore"` changes this |
| Tentative | Blocked |
| Time with no zone | The property's own time |
| Zone with a non-standard name | Uses the definition in the file; with none, the event is unreadable |

### 7. ical.js, with checks around it

| Option | Why or why not |
|---|---|
| **ical.js** 2.2 | Gives the raw structure, refuses broken grammar, and has no dependencies |
| node-ical | Released more often, but it also downloads and interprets events. Rental Sync needs to see what was odd before it is smoothed over |
| Own parser | Folding, escaping and parameters are solved problems |

Trying it on damaged files first showed three things to guard against: it accepts 31 February, it lets `END:VTODO` close an event, and its error messages quote the feed, which can contain a guest's name. `parse.ts` and `read.ts` handle all three. ical.js last had a release in August 2025; because one file knows about it, replacing it would be contained.

### 8. Saving needs the revision that was loaded

`commit(plan, revision)` must do nothing if the stored blocks have changed since `load`. This is *optimistic concurrency*: no lock is held while a slow site answers. The store is loaded *before* the calendar is read, so an old download that arrives late cannot overwrite a newer one.

`commit` is called even when the plan has no changes, and moves the revision every time. Otherwise a late sync could report "nothing changed", and record a complete read, about blocks that a newer sync has since replaced.

### 9. Addresses are checked while connecting

A server that downloads any link it is given can be sent to places only it can reach, such as a cloud's credential service at `169.254.169.254`. This is *server-side request forgery* (SSRF).

The obvious defence, looking up the name, checking the address, then calling `fetch`, has a hole: `fetch` looks the name up again, and an attacker's DNS can give a different answer (*DNS rebinding*). Here the check is inside the lookup that the connection itself uses, so there is no second answer. This is why the code uses `node:https`: it accepts a lookup function, and built-in `fetch` does not.

- IPv4 blocks a list of special ranges. IPv6 allows only the public range, so anything unusual is refused without being named.
- If a name has one public and one private address, it is refused.
- Each redirect is treated as a new link. Links to bare addresses, other ports or plain HTTP are refused.
- Bodies are requested uncompressed, so a tiny file cannot unpack into a huge one.

*Cost:* no proxy support, and no networks that reach IPv4 through NAT64.

### 10. Retries are stored, not slept

After a failure, the next attempt time is saved and the process moves on. Waits double from one minute up to the normal interval, with a random part so that sources that failed together do not return together. `Retry-After` is respected. A wrong link (404, 401) waits the full interval, since only a person can fix it. A feed that has just become partly unreadable is read once more after a minute, in case that passes too, and then at the normal interval.

The alternative, waiting inside the process, loses the retry if the process stops and costs money on serverless hosts.

*Cost:* the host must call `syncDue` often enough. Two overlapping calls may read the same feed twice; the revision check keeps that harmless.

### 11. Blocks first, then history

They are two writes. If the process stops between them, the source looks older than it is and is read again. The other order could call a source fresh when its bookings were never saved.

### 12. Freshness has four answers

`never-read`, `stale`, `incomplete` and `current`. Only a source whose last attempt read everything is `current`. The time counts from the last *complete* read, so a feed that is always partly unreadable ends up `stale` rather than looking tolerable for ever. "We don't know" must not look like "nothing is booked". One thing cannot be seen from here: a site that keeps serving an old copy of its own calendar.

### 13. Errors carry facts, not causes

Network errors name the host, and some include the whole link. `CalendarUnavailable` keeps a code, whether a retry may help, and the HTTP status. Debugging is a little harder; the link stays out of the logs.

### 14. Separate entry points

`rental-sync` imports nothing from Node, so it can be used where Node's modules do not exist. `rental-sync/fetch` and `rental-sync/sqlite` need Node. Node 22 prints a warning that its SQLite module is experimental.

### 15. Outbound calendars say only "Not available"

Anyone with the link can read the file, so it holds dates and nothing else: no names, no source, no reason. Nights that touch are merged, which also hides where one stay ends and the next begins.

Event IDs are made from the dates and the calendar's ID, so the same nights always have the same ID and nothing has to be stored.

*Cost:* when a stay is added next to another, the merged event has new dates and so a new ID. The receiving site sees one event replaced by another.

### 16. One calendar for each site

If Airbnb's booking were sent back to Airbnb, Airbnb could block its own nights with our copy of it. The guest cancels, our copy keeps the nights blocked there, and we keep ours because Airbnb still shows them. So a site is never sent its own blocks.

### 17. Our own events are recognised by ID and dates

When an event comes back with our ID and the dates in that ID, it says nothing new and is skipped. If the dates differ, someone changed it, and it counts as an ordinary event: doubt leads to blocking.

### 18. Copies under new IDs are marked, not ignored

A site may export what it imported under IDs of its own. With two such sites, a cancelled stay lives on: each shows its copy of the other's copy. `loops.test.ts` shows this happening when the protection is off.

Nothing in the file says "this is a copy", so `echoes` works from timing. If a *new* block holds only nights we were already sending to that site, it is marked. A marked block still blocks its nights, but is left out of every outbound calendar, and that breaks the circle. A block that was there before we sent its nights is the original and is never marked, as long as it keeps its ID. Renamed, it looks new. In an incomplete read the new ID may not be stored (decision 2), so the first complete read is when it counts as new.

A mark can be wrong: two guests may really have booked the same nights. So:

- A marked block still blocks here and is listed as a conflict.
- It loses the mark at once if it gains a night we never sent.
- When we stop sending the nights, a copy should vanish. If it is still there after `graceMs` (6 hours by default), it is treated as real. Set this longer than the site takes to refresh.
- `verdict` lets a person say "own" or "copy". "Own" also works on a block that the site no longer shows.

*Cost:* suppose a real booking is marked, and the other stay is then cancelled. For up to the grace period, other sites are not told about the real one. That is why `echoes` is off unless the host turns it on, for sites known to do this. Whether Airbnb or Vrbo do is not confirmed.

*Not for owners who copy by hand.* A booking on one site and the owner's own copy on the other look the same here. If the copy is read first, the real booking is the new block, and it is marked. It is then not sent to the other site, and removing the copy there opens the nights. `copies.test.ts` shows it. Leave `echoes` off while copies are made by hand.

*Not solved:* two sites that import each other directly, if both pass on what they import. They keep a cancelled stay alive by themselves, also when this library sends nothing. Only removing a link ends it. With a link in one direction the sites alone are fine, but also sending to them closes the circle.

*Not solved:* a stay made and cancelled between two reads, when both sites are also read at the same moment, can leave two unmarked copies. The nights stay blocked and show up as a conflict until a person gives a verdict. Reading one property's sources one after another avoids it. `syncDue` reads four at a time by default, so pass `concurrency: 1` when using `echoes`.

### 19. The demo is one file that runs the real library

`npm run demo` bundles `demo/main.ts` with the library into one page. There is no server behind it, so it cannot leak or store anything, and the demo cannot drift from the code. esbuild is a development dependency only.

### 20. A release waits for a person

The release workflow can only *stage* a package on npm. Making it public takes two-factor authentication by a person. The usual way, a workflow that publishes with a stored token, means that anyone who gets the token, or gets a change into the workflow, can ship code to every user.

Building and staging are separate jobs. Building runs code from dependencies, so it gets no permissions; staging has the permission, and runs none of that code.

*Cost:* a release cannot be fully automatic, and the first one has manual setup. [RELEASING.md](RELEASING.md) has the steps.

### 21. The SQLite file knows its version

A release that finds tables from another version stops instead of guessing, because a lost block would open a night. The number is in its own table, not in SQLite's `user_version`, since the file may belong to the host.

### 22. Other choices

- **ES modules only.** Every supported Node version can also `require` them.
- **`private: true`** in `package.json` makes an accidental `npm publish` fail. It goes just before the first release.
- **`skipLibCheck`** is on because ical.js ships types that do not compile under strict settings. They do not reach this package's public types; `check:package` checks those without it.

### 23. The service is a reference host

`service/` is a small service around the library, started in December 2026. It is planned to have an API, Postgres storage, scheduled workers, logs and metrics, and a Docker lab with a made-up booking site; [STATUS.md](STATUS.md) says how far it is. It shows what a host needs, built once, and is for synthetic calendars only. It is never published.

It uses the library only through its package, as any host would, and the library never imports from it. Its API never shows a block's key or the library's release ID, since both contain the feed's event ID, which can name a guest; it shows hashes of them instead. Its workers run each job through the library's `syncDue`, with every write checked against the job's lease, so the library's own retry timing applies, and a release opens only through the library's `approveRelease`. Its logs and metrics are built from the library's `Attempt`, which holds codes and counts only, so they need no scrubbing. It holds no users, emails, stays or reservations: those belong to the application that uses the library. Its own decisions are in [service/LEARNING.md](service/LEARNING.md).

*Cost:* every change to the library must now pass the service's tests as well.

## Fitting it into an application

The host provides a `BlockStore` and `HistoryStore` over its own database, an approval policy, and something that calls `syncDue`. `src/node/sqlite.ts` is the example to follow; run the cases in `test/stores.test.ts` against a new store. It must also:

1. Keep external blocks apart from its own reservations and manual blocks. Rental Sync never sees those and so cannot delete them.
2. Treat a release as "this source no longer needs the night". The night is available only if nothing else holds it: see `unavailableRanges`. If you send calendars to sites, also compare `outboundRanges` for each site before and after. A site is never sent its own nights, so one can open there while another source still holds it here.
3. Check who may see or change a source. Rental Sync knows nothing about users or tenants.
4. Store links encrypted, and decide who may enter one.
5. Delete old attempts and past blocks when it no longer wants them.
6. Serve outbound calendars, one per site, with an error and not an empty file when data is missing.
7. Not turn an external event into a confirmed reservation or a guest record.

## What the platforms document

Read on 16 December 2026. No behaviour is specific to one platform yet.

| Source | Says | So |
|---|---|---|
| [Airbnb: sync calendars](https://www.airbnb.com/help/article/99) | Imports refresh about every 3 hours. Up to 2 years are imported. An imported link must end in `.ics` | Never promise real time. Links to our calendars need that ending |
| Same page | Its calendar also shows nights blocked by advance notice, preparation time and minimum stays | An event is not a booking. Such blocks may come and go, so expect some routine release proposals |
| [Vrbo: import a calendar](https://help.vrbo.com/articles/How-do-I-import-my-iCal-or-Google-calendar) | Syncs every 30 minutes. Five calendars per property. Change `webcal` links to `https` | `webcal` links are accepted |
| Same page | Export can include tentative bookings, shown as blocked | Tentative means blocked |
| [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545) | End dates are exclusive. A date with no end lasts one day. UIDs are unique | Decisions 4 and 5 |

**Not confirmed.** Neither page says what exported events contain, whether UIDs are stable, whether imported nights are exported again, or whether past stays are dropped. Vrbo's separate export page and Booking.com's calendar page refused automated reading. The code depends on none of these; check them with real feeds, using `npm run inspect-feed`.
