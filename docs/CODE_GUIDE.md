# Code guide: understand it, explain it, change it

A hands-on path through the code. [service/LEARNING.md](../service/LEARNING.md) explains *why* each decision was made, milestone by milestone. This guide is the practical companion: where things are, how one sync flows through the files, and exercises that make you change real code and watch the tests react.

Plan on about two evenings for sections 1 to 4, and an hour per exercise.

## 1. Run everything first

```bash
npm ci && npm run verify                 # the library: lint, types, 389 tests, demo build, API check
cd service && npm ci && npm run verify   # the service: types, build, 306 tests (needs Docker for Postgres)
```

Useful while working:

| To | Run |
|---|---|
| Run one test file | `npx vitest run test/plan.test.ts` (from the folder it lives in) |
| Run tests matching a name | `npx vitest run -t "cut short"` |
| Re-run on save | `npx vitest test/plan.test.ts` |
| See the library working | `npm run showcase`, then http://localhost:4173 |
| Run the whole service | `cd service && docker compose --profile grafana up --build --wait` ([LAB.md](../service/LAB.md)) |
| Look inside the lab's database | `docker compose exec postgres psql -U rental_sync rental_sync` |
| Follow a worker's logs | `docker compose logs -f worker` |

## 2. The map

### The library (`src/`): every decision, no I/O

| File | What it does | Read it for |
|---|---|---|
| [ical/read.ts](../src/ical/read.ts) | Calendar text → claimed nights, plus every problem found | How "complete / incomplete / rejected" is decided |
| [plan.ts](../src/plan.ts) | Stored blocks + a new reading → a list of changes and release proposals | **The core rule.** `planSync` at line 137 |
| [sync.ts](../src/sync.ts) | `syncSource`: download, read, plan, save, as one call | How the pieces join |
| [dates.ts](../src/dates.ts) | Half-open ranges of nights: merge, subtract, intersect | Why check-out day is never a night |
| [time-zone.ts](../src/time-zone.ts) | An instant → the calendar day in a property's zone | The "2 a.m. UTC is still yesterday" case |
| [conflicts.ts](../src/conflicts.ts) | Nights held twice; what to send each other site | `outboundRanges` |
| [ical/write.ts](../src/ical/write.ts) | Ranges → a dates-only calendar with stable IDs | `writeCalendar`, `parseOwnUid` |
| [history.ts](../src/history.ts) | Each attempt → the source's state, freshness, next retry | Backoff and staleness |
| [store.ts](../src/store.ts) | The storage interface, with revision checks | What any database adapter must promise |
| [node/download.ts](../src/node/download.ts) | The safe downloader | SSRF defences |

### The service (`service/src/`): the library, plus a database, an API and workers

| File | What it does |
|---|---|
| [api/routes.ts](../service/src/api/routes.ts) | The `/v1` routes. Handlers only check, call the database layer and shape the answer |
| [api/schemas.ts](../service/src/api/schemas.ts) | Every request and response shape, once: validation, types and OpenAPI all come from here |
| [api/calendars.ts](../service/src/api/calendars.ts) | Published calendars: managing them, and the public `/calendars/{secret}.ics` route |
| [api/idempotency.ts](../service/src/api/idempotency.ts), [api/problems.ts](../service/src/api/problems.ts) | `Idempotency-Key`, and RFC 9457 errors |
| [jobs/queue.ts](../service/src/jobs/queue.ts) | The job queue: `claim` (line 58), `renew`, `holdLease`, `finish`, retry delays |
| [jobs/worker.ts](../service/src/jobs/worker.ts) | Takes jobs and runs each through the library: `#run` (line 367) |
| [db/store.ts](../service/src/db/store.ts) | The library's storage interface over Postgres |
| [db/sources.ts](../service/src/db/sources.ts), [links.ts](../service/src/links.ts) | Sources, and their links encrypted with AES-256-GCM |
| [outbound.ts](../service/src/outbound.ts), [db/outbound.ts](../service/src/db/outbound.ts) | What a published calendar contains, and its storage |
| [observability/](../service/src/observability/) | Logs, metrics, health checks, the operator's status view |
| [lab/](../service/src/lab/) | The made-up booking site, its faults, simulated platforms, demo commands |
| [migrations/](../service/migrations/) | The schema, as numbered SQL files, checksummed in `migrations.lock` |

## 3. Follow one sync through the code

Open each file at the place named and read about 30 lines. Afterwards, try telling the whole story aloud in two minutes.

1. **Something asks for a read.** Either `POST …/sync-requests` ([routes.ts](../service/src/api/routes.ts), search `sync-requests`) or the schedule, `enqueueDue` in [queue.ts:34](../service/src/jobs/queue.ts). Both insert a `sync_requests` row. A unique index allows only one waiting row per source, see [0002_api.sql:41](../service/migrations/0002_api.sql).
2. **A worker claims it.** [queue.ts:58](../service/src/jobs/queue.ts): `FOR UPDATE SKIP LOCKED` picks a row no other worker holds, sets a lease and a new **fencing token**. A heartbeat renews it every `leaseMs / 3` (see [worker.ts](../service/src/jobs/worker.ts), search `heartbeat`).
3. **The worker decrypts the link and downloads.** `#run` in [worker.ts:367](../service/src/jobs/worker.ts) builds the library's `SyncRequest`. Outside the lab, the download is [node/download.ts](../src/node/download.ts).
4. **The library reads and plans.** `syncSource` → `readFeed` → `planSync`. In [plan.ts:137](../src/plan.ts):
   - a `rejected` reading returns no changes at all (line 140);
   - new nights are added straight away (`mergeRanges([...held, ...claim])`);
   - nights no longer claimed become a **release proposal**, only on a complete read, and only if no other event still holds them (lines 172–209);
   - the proposal's ID contains the exact nights and reason, so an approval for different nights cannot match.
5. **The plan is saved, or refused.** [db/store.ts](../service/src/db/store.ts) `commitBlocks` writes in one transaction that also checks the source's revision and the job's fencing token (`holdLease`, [queue.ts:120](../service/src/jobs/queue.ts)). A worker that lost its lease gets nothing written.
6. **The attempt is recorded and the job finished**, in the same transaction ([worker.ts](../service/src/jobs/worker.ts), search `record:`). Failures are retried with backoff, `DEFAULT_RETRIES` in [queue.ts:162](../service/src/jobs/queue.ts).
7. **Other sites see the change** the next time they download their calendar: `serveCalendars` in [api/calendars.ts](../service/src/api/calendars.ts) → `outboundNights` in [outbound.ts](../service/src/outbound.ts) → `writeCalendar`.

## 4. Five ideas to be able to explain without notes

| Idea | Thirty-second version | Where |
|---|---|---|
| **Fail safe, asymmetrically** | Reopening a booked night is far worse than holding a free one. So nothing automatic can reopen a night: only an approved, exact release can. | [plan.ts](../src/plan.ts), LEARNING ch. 5 "Why no failure can open a night" |
| **Four kinds of read** | Complete, incomplete, rejected, unavailable. Only complete may propose a release; only complete or incomplete may add. | [ical/read.ts](../src/ical/read.ts), [sync.ts](../src/sync.ts) |
| **Leases plus fencing** | A lease says "this job is mine for 60 s". A fencing token makes a worker that slept past its lease harmless, because its writes are refused. | [queue.ts](../service/src/jobs/queue.ts), LEARNING ch. 5 |
| **Postgres as the queue** | A few reads a second does not need a broker. Same database means the result and the job end commit together. | LEARNING ch. 5 "One queue, in Postgres" |
| **Never an empty published calendar** | A site reads an empty file as "all free", so when unsure the service answers 503, which sites treat as "try later". | [api/calendars.ts](../service/src/api/calendars.ts), LEARNING ch. 9 |

## 5. Exercises: change real code

Each one names the files, the steps, and how you know it worked. Work on a branch (`git switch -c practice`) and throw it away afterwards (`git switch main && git branch -D practice`).

### Exercise 1: watch a test catch you (15 min)

1. In [service/src/db/outbound.ts:81](../service/src/db/outbound.ts), change `MAX_CALENDARS` from `20` to `25`.
2. Run `cd service && npx vitest run test/two-way.test.ts -t "limit"`.
3. **Expect** a failure: 30 requests at once now create more than 18 calendars. Read the test (search `too-many`) and explain *why* the expected numbers are 18 and 12.
4. Undo the change.

### Exercise 2: break the core rule on purpose (20 min)

1. In [src/plan.ts](../src/plan.ts), find `if (approve(proposal))` and change it to `if (true)`, which means "approve every release".
2. Run `npx vitest run` at the root. When this guide was written, 36 tests in 7 files failed. Read one failing test's name: it describes a situation where an automatic release would reopen a booked night.
3. Undo. Then try a subtler mutation: delete the `if (reading.status === "rejected")` early return. Which tests catch it? (5 tests in 2 files, when this was written.)

This is how the milestones were checked: a safeguard nobody tests is not a safeguard.

### Exercise 3: add a fault to the failure suite (45 min)

Goal: a site that answers `200` with `content-type: text/html` but a valid calendar body.

1. Add the fault to the `Fault` union and to `FAULTS` in [service/src/lab/faults.ts](../service/src/lab/faults.ts), and a `case` in `serveFault`.
2. Add a row to `MATRIX` in [service/test/failures.test.ts:91](../service/test/failures.test.ts) with the result you expect. Decide first: should the content type matter, or only the content? Check what [ical/read.ts](../src/ical/read.ts) and [node/download.ts](../src/node/download.ts) actually look at.
3. Run `npx vitest run test/failures.test.ts`. If your expectation was wrong, work out from the code which one is right, and why.

### Exercise 4: add a field to the API (1 hour)

Goal: `GET …/calendars` shows `nights`, how many nights the calendar currently publishes.

1. Add `nights: Type.Integer({ minimum: 0 })` to `OutboundCalendar` in [api/schemas.ts](../service/src/api/schemas.ts).
2. In [api/calendars.ts](../service/src/api/calendars.ts), compute it with `outboundNights` (count nights with `nightsOf` from the library) and add it to the view.
3. Run `npm run typecheck`. TypeScript and the response schema will point at every place to update.
4. Regenerate the docs: `npm run openapi && npx biome format --write openapi.json`. [test/openapi.test.ts](../service/test/openapi.test.ts) fails until the committed file matches.
5. Add an expectation in [test/two-way.test.ts](../service/test/two-way.test.ts).

**Think about:** `outboundNights` can throw or report `neverRead`. What should the list show then? (Hint: the public route answers 503. What is the honest value here?)

### Exercise 5: change the published calendar's wording (1 hour, library)

Goal: let a caller choose the event text instead of the fixed `Not available`.

1. Add an optional `summary` to `WriteOptions` in [src/ical/write.ts](../src/ical/write.ts). Escape it: iCalendar text needs `\`, `;`, `,` and newlines escaped.
2. Add tests in [test/outbound.test.ts](../test/outbound.test.ts), including one with a comma and a newline.
3. Run `npm run check:api`. It fails because the public API changed. Read [scripts/check-api.mjs](../scripts/check-api.mjs), then accept the change with `npm run api:accept`, and note it in [CHANGELOG.md](../CHANGELOG.md).

**Think about:** could an owner put a guest's name in this field? Should the library allow that? (See "Privacy" in the case study.)

### Exercise 6: implement proposal 0001 (a weekend, stretch)

[service/proposals/0001-real-booking-verdict.md](../service/proposals/0001-real-booking-verdict.md) describes a narrow, reviewable change: a route, a job kind, a few lines in the worker, and a list of tests to write. It is the best preparation for a "walk me through a change you'd make" interview question, because you can show the design, the risks and the tests together.

## 6. When something does not work

| Symptom | Look at |
|---|---|
| Service tests say "The tests need Postgres" | Docker is not running, or set `TEST_DATABASE_URL` |
| A test times out on your machine only | Run it alone; the suites start real HTTPS servers and Postgres, and a busy laptop is slower |
| `openapi.test.ts` fails | You changed a schema: `npm run openapi` and format, as in exercise 4 |
| `check:api` fails | You changed the library's public API: exercise 5, step 3 |
| `check:private` fails | It found something that looks like a real link, email or token in a tracked file. Never commit real calendar links |
| The lab refuses to migrate after you edit a migration | Migrations are checksummed. Never edit an applied one: add a new numbered file. For the lab only, `docker compose down -v` deletes its synthetic data |

## 7. Check yourself

You understand the project when you can answer these without notes, and point at the code:

1. Why does an empty calendar not release anything automatically, even though it is a valid file?
2. A worker freezes for 90 s while holding a job. What happens to the job, and to that worker's write when it wakes?
3. Why is the release ID built from the nights and the reason, instead of being a random ID?
4. What stops Airbnb's own bookings from being sent back to Airbnb? What stops our events from being read back as new bookings?
5. Why does the public calendar route answer 503 when a source has never been read?
6. What does this project *not* guarantee, and why can no iCalendar integration guarantee it?

More, with answers, at the end of [LEARNING.md](../service/LEARNING.md) (the "Questions" chapter).
