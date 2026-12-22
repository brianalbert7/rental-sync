# Case study: syncing calendars you do not control, without ever quietly reopening a night

**Rental Sync** keeps the availability of a vacation rental in step across booking sites (Airbnb, Vrbo, Booking.com and others) through iCalendar (`.ics`) links. It is an open-source TypeScript library plus a reference backend service built on it: a REST API, a Postgres job queue, workers, metrics, a Docker lab, and a failure and benchmark suite.

> **What is real and what is simulated.** Everything measured here ran against **synthetic calendars**: a made-up booking site in Docker and simulated platforms in tests. The service has **never been deployed** and has **no users**. The library is public and tested but **not yet released to npm** or used in production. Real Airbnb and Vrbo calendars are being *observed*, read-only, with the owner's permission, to check the assumptions. That work is unfinished and no result here depends on it.

## 1. The problem

An owner lists one house on two sites. Each site exports a calendar file of its bookings and imports the other's, refreshing whenever it chooses, often hours apart. The format is simple, and easy to get dangerously wrong:

| What goes wrong | Why it matters |
|---|---|
| A download that failed and a calendar with no bookings both look like "no events" | Treat the first as the second and every booked night goes back on sale |
| A check-out day is not a booked night | Off by one: a lost night, or one sold twice |
| `02:00Z` on the 11th is still the evening of the 10th in Florida | Wrong night blocked |
| A site re-issues event IDs | It looks as if every booking was cancelled and remade |
| Two sites import each other's calendars | A cancelled stay can be kept alive for ever by the loop |
| A sign-in page, a cut-off file, a stale cached copy, all served as `200 OK` | Plausible-looking data that is wrong |

The integration's real difficulty is not reading the format. It is **deciding what to believe about systems you do not control**.

## 2. The rule everything follows

> **New nights are blocked at once. A night is reopened only when a person approves that exact release.**

The two errors are not symmetric. Blocking a night that turns out to be free costs one night of revenue and is visible. Reopening a night that is booked causes a double booking, which is a guest standing at a locked door. So the system is designed to make the second error impossible by any automatic path, and to accept more of the first.

![One sync, and where it stops when something is wrong](images/sync-pipeline.svg)

## 3. Architecture

![Architecture](images/architecture.svg)

**A pure core, with adapters around it.** The library's decisions (`readFeed`, `planSync`, `findConflicts`, `outboundRanges`, `writeCalendar`) take values and return values: no clock, network or database. That made them cheap to test thoroughly and let the same code run in a browser demo, in SQLite, and inside the Postgres service. The network (`rental-sync/fetch`) and storage (memory, SQLite, Postgres) are separate adapters behind small interfaces.

**The service** (in [`service/`](../service/)) is what a product would build around the library:

| Part | Choice | Why |
|---|---|---|
| API | Fastify 5, TypeBox schemas, OpenAPI 3.1 generated from them | One source of truth for validation, docs and types |
| Errors | RFC 9457 problem documents, stable codes | Clients branch on a code, never on wording; errors never echo input |
| Writes | `Idempotency-Key` with stored responses | A retried POST cannot approve twice or queue twice |
| Jobs | A Postgres table, `FOR UPDATE SKIP LOCKED`, 60 s leases, fencing tokens | No Redis or broker to run; the job commits with the data it changes |
| Secrets | Calendar links AES-256-GCM encrypted with key rotation; API tokens and published links stored as SHA-256 hashes | A database dump does not leak calendars |
| Operations | `/healthz`, `/readyz` and `/metrics` on an operations port apart from the API's; pino JSON logs; Prometheus; Grafana dashboard; alert rules | Liveness is not readiness; operators see staleness before owners do |
| Delivery | One image, two entry points, Docker Compose lab, non-root read-only containers, checksummed SQL migrations | Reproducible in two commands |

![A job's life in the Postgres queue](images/job-lifecycle.svg)

## 4. Key engineering decisions

**1. A failed read changes nothing; a partial read may only add.** Every read ends in one of four states: `complete`, `incomplete` (partly understood), `rejected` (not a usable calendar) or `unavailable` (could not download). Only `complete` may *propose* a release. A sign-in page, a 503, a timeout: all leave stored nights exactly as they were. A truncated file may add the nights it clearly shows, and removes none.

**2. Releases are exact, and an approval is bound to them.** A release ID encodes the source, the event, the reason, the exact nights and when the question first arose. If the next read changes any of that, the old approval no longer matches and opens nothing. A forged or stale approval is a 404, not a partial release.

**3. Optimistic concurrency plus lease fencing.** Each source has a revision. A worker that read the calendar, paused (GC, a slow network, a laptop lid) and woke after another worker had taken its job cannot overwrite newer state: its write checks both the revision and its lease's fencing token in the same transaction. This was tested by deliberately stalling a worker past its lease.

**4. A Postgres queue, not a broker.** Booking sites are documented to refresh imported calendars every 30 minutes to a few hours (the real-feed observation that will confirm this is unfinished), so even 5,000 calendars need under 3 reads a second. At that rate row locks are enough, and keeping the job in the same database as the data gives atomic "save the result and finish the job" for free. The trade-off (a worker that dies holds its jobs until the 60 s lease expires) is measured below and documented.

**5. Publishing calendars to other sites without leaking or looping.** Each site gets its own feed at a secret link, holding only dates and the words "Not available", never guest names or the site's own bookings. If the service cannot be sure of the nights (database down, a calendar never read), it answers `503 Retry-After`, never an empty file, because a site reads an empty calendar as "everything is free". Loops are broken in three layers: never send a site its own nights; recognise our own event IDs when they come back; optionally mark copies a site re-exports under new IDs.

![Two-way sync](images/two-way.svg)

**6. Privacy by construction.** Event IDs from feeds can contain guest names, so the API shows only hashes. Log lines carry the route pattern, never the URL. The request serializer is emptied, and problem documents never echo input. A lab test scans every container's logs for link tokens and guest names.

## 5. How it was verified

| Kind | What | Result |
|---|---|---|
| Library tests | 389 tests on Node 22 and 24: time zones, half-open ranges, malformed feeds, copies, loops, races, a local HTTPS booking site | Pass in CI on every push |
| Service tests | 306 tests against a real Postgres 17 (a throwaway Docker container, or CI's service container), including a randomized search that fires forged, stale, replayed and concurrent approvals and checks a ledger of every night | Pass in CI on Node 22 and 24 |
| Two-way tests | 25 tests with two simulated platforms that book, refuse blocked nights and import on demand, covering cancellations, overlaps, delays, outages on both sides, link privacy | Pass |
| Mutation checks | Seven milestone 7 safeguards broken on purpose, one at a time | Each made at least one test fail |
| Lab checks | 19 end-to-end checks on the full Docker Compose stack, including a log scan for secrets | Pass in CI |
| Independent reviews | A separate review after every milestone, by a separate AI agent with no part in writing the code | Every must-fix finding fixed before pushing, with a test when it was a code defect |

**Failure drills** (lab, synthetic, [BENCHMARKS.md](../service/BENCHMARKS.md)):

| Drill | Result |
|---|---|
| 18 kinds of calendar fault (503, 429, 404, sign-in page, half a file, connection reset, empty, stale copy, redirect, oversized, 30 s hang…) on up to 200 calendars each | **0 nights opened**, 0 jobs left claimed; back to normal 0.5 to 1.8 s after each fault ended |
| Postgres stopped for 60 s mid-run | **0 of 23,282 saved attempts lost**; API readiness back 0.5 s after Postgres; first read about 2 s later |
| A worker killed with `SIGKILL` mid-run | 0 attempts lost; its jobs taken back when their 60 s lease ran out, all read again 66 s after the kill |
| Repeated on GitHub's 4-core runner | Same safety results; slower throughput |

**Throughput** (same caveats): 5,000 calendars re-read in 29 s with one worker and 11 s with four on an M2 Pro laptop; 43 s and 26 s on GitHub's runner. Reading and planning a 1,000-event calendar takes about 6 ms. Speed was never the constraint; correctness under failure was.

![Grafana dashboard after a simulated outage](images/grafana.png)

*The lab's dashboard while the demo scenarios ran: at 13:08 two of the city loft's calendars fail (4 and 3 consecutive failures, bottom left), nights held stay unchanged throughout (top right), then both recover. Synthetic data.*

## 6. What it does not do (and says so)

- **It cannot prevent double bookings.** Sites refresh on their own schedule; two guests can book the same night in between. It narrows the window and reports the conflict.
- **It is not real-time.** iCalendar is polling over files.
- **It cannot always tell a re-exported copy from a real booking.** The timing heuristic is opt-in per site. A per-booking "this is real" override is [proposed, not built](../service/proposals/0001-real-booking-verdict.md).
- **The service has not run in production.** There is no auth beyond API tokens, no multi-tenant isolation, and a documented gap in rolling deploys (old workers during a migration). [DEPLOYMENT.md](../service/DEPLOYMENT.md) lists what production would need.
- **Benchmarks are from one laptop and one CI runner,** with synthetic calendars of five stays each.

## 7. Trade-offs I would revisit

| Decision | Cost accepted | When I would change it |
|---|---|---|
| Postgres as the queue | A dead worker's jobs wait up to 60 s | If reads had to be sub-minute, or jobs got long: shorter leases, or a broker |
| Every release needs a person | Owners must click; stale feeds pile up questions | With real-feed history, auto-approve narrow, well-understood cases (for example, the booking's own site confirmed a cancellation twice) |
| Copy detection by timing | Can hide a real overlapping booking from other sites | Proposal 0001: a per-booking override, carried out by the worker |
| One repository, library plus service | The service is coupled to the library's release cadence | When the library is on npm, pin it like any dependency |

## 8. What I learned

- **Integration work is mostly deciding what to believe.** The parser was a small part. Most of the design is about states between "worked" and "failed": partial, stale, a copy, a loop.
- **Asymmetric risk should shape the API.** Making release an explicit, exact, approvable object turned a safety property into something a type and a 404 enforce.
- **Test the rule from the outside.** The strongest tests do not check functions; they snapshot every stored night, break something, and compare.
- **Write the limitation down when you find it.** Many review findings were about claims, not code: docs that promised more than the tests proved.

## How it was built

Directed by Brian Albert, who set the requirements and safety rules and approved each design decision. The code, the tests and most design proposals were written with an AI coding assistant (Claude Code), as the commit history shows. Each milestone had written requirements, a review by a separate AI agent, and verification before anything was pushed. The [code guide](CODE_GUIDE.md) is how the author (and any reader) learns to explain and change every part.

## Links

[README](../README.md) · [Architecture decisions](../ARCHITECTURE.md) · [Service](../service/README.md) · [Benchmarks](../service/BENCHMARKS.md) · [Lab](../service/LAB.md) · [Demo script](DEMO_SCRIPT.md) · [Code guide](CODE_GUIDE.md)
