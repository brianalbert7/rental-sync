# Rental Sync service

A reference service around the Rental Sync library: the host that the library's [ARCHITECTURE.md](../ARCHITECTURE.md#fitting-it-into-an-application) describes, built once and generically, for **synthetic calendars only**.

> **Status: milestones 1 to 8 of 8 complete (a reference service, not deployed).** It has a REST API with token authentication and interactive documentation at `/docs`, workers that read calendars on a schedule and carry out requests from the API, structured logs, health probes and Prometheus metrics, Postgres storage with migrations, encrypted calendar links, a Docker lab that runs it all against a made-up booking site, a failure suite, measured benchmarks ([BENCHMARKS.md](BENCHMARKS.md)), and calendars it publishes for each booking site to import, tested in both directions against simulated sites. Nothing is deployed; [DEPLOYMENT.md](DEPLOYMENT.md) says how it would be. Do not give it real calendar links: it is built and tested for synthetic calendars only. For an overview, start with the [case study](../docs/CASE_STUDY.md).

**To try it:** `docker compose up --build --wait` in this folder, then open http://127.0.0.1:3000/docs. [LAB.md](LAB.md) explains the lab, its scenarios and what to do when something goes wrong.

## What it will be

A REST API with an OpenAPI description, Postgres storage with versioned migrations, background workers that cannot read the same calendar twice at once, structured logs without secrets, health checks and metrics, and a Docker lab that runs it all against a made-up booking site. The library decides what a calendar means; the service only stores, schedules and exposes.

## What it will not be

It has no users or accounts, sends no emails, and knows nothing of stays, reservations or guests. Those belong to the application that uses the library. It is not deployed anywhere, and nothing here costs money to run.

## Decisions

| # | Decision | Why |
|---|---|---|
| S1 | Lives in `service/` in this repository, with its own `package.json`, never published | One story in one place. The library's npm package, public API and checks do not change |
| S2 | Fastify, JSON Schema on every route, Postgres 17 with plain SQL migrations, no ORM | The API description is generated from the same schemas that check requests, so it cannot drift. The SQL is part of what is shown |
| S3 | One API token, no users | Accounts belong to the host application |
| S4 | Outbound calendars last, and optional | The library already writes them; serving one is a thin route |
| S5 | Built only while the library's first host integration waits for real-calendar checks | That integration comes first |
| S6 | No hosting and no cost. Docker runs locally and in GitHub Actions | It is built so that deploying later is configuration, not a rewrite; see [LEARNING.md](LEARNING.md#ready-for-a-cloud) |

It uses the library only through its package (`"rental-sync": "file:.."`), exactly as any other host would, so it cannot depend on anything the library does not export.

## Run it

The quickest way is the [Docker lab](LAB.md). Without Docker:

```bash
npm ci && npm run build        # the library, in the repository's root
cd service
npm ci --ignore-scripts
npm run build
npm run token                  # prints a token, once, and its hash
DATABASE_URL=… npm run migrate
DATABASE_URL=… LINK_KEYS=… API_TOKEN_HASHES=… npm start
DATABASE_URL=… LINK_KEYS=… npm run worker     # as many as you like, anywhere
```

Then open http://127.0.0.1:3000/docs, choose **Authorize**, paste the token, and try the routes. Every call to `/v1` needs `Authorization: Bearer <token>`.

| Variable | Default | |
|---|---|---|
| `HOST` | `127.0.0.1` | Where to listen. `0.0.0.0` only inside a container |
| `PORT` | `3000` | |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | How long a stop may take before the process exits with an error |
| `DATABASE_URL` | | `postgres://…`. Required. Never printed |
| `DATABASE_URL_FILE`, `LINK_KEYS_FILE`, `API_TOKEN_HASHES_FILE` | | A file holding the secret instead, as Docker and Kubernetes supply them. Not both forms of one |
| `LINK_KEYS` | | Keys for calendar links: `1:<base64>,2:<base64>`, each 32 bytes from `openssl rand -base64 32`. New links use the highest version. Required. Never printed |
| `API_TOKEN_HASHES` | | SHA-256 hashes of the API tokens, in hex, separated by commas. Required. Several allow a token to be replaced without downtime |
| `WORKER_CONCURRENCY` | `4` | Calendars one worker process reads at once |
| `METRICS_HOST` | `127.0.0.1` | Where the operations port listens |
| `METRICS_PORT` | API `9464`, worker `9465` | Probes and `/metrics`. `0` for none |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Logs are JSON lines on standard output |
| `LAB_CALENDAR_HOST`, `LAB_CALENDAR_CA_FILE` | | Worker, Docker lab only: read calendars on this one host with this CA. Unset everywhere else. See [LAB.md](LAB.md#how-the-workers-reach-a-private-address) |

A bad value stops the process at once with a message that names the variable, never its value.

| Command | Does |
|---|---|
| `npm run migrate` | Applies the migrations in `migrations/` that the database has not had, each in its own transaction. Run it once per release, before starting the new version |
| `npm run reencrypt` | After a new key is added to `LINK_KEYS`, encrypts every link with it. Then the old key can be removed |
| `npm run worker` | Reads calendars that are due, and carries out "sync now" and approvals. Several may run at once: they share the work through the database and never take the same job. Stops cleanly on SIGTERM |
| `npm run token` | Makes an API token. The token goes to the client; its hash goes into `API_TOKEN_HASHES` |
| `npm run openapi` | Writes [openapi.json](openapi.json) from the routes. A test fails if the committed file differs |

## Operations

Each process has two ports. The API serves clients on `PORT`. Both the API and every worker serve operations on `METRICS_PORT`, which is never exposed to clients:

| Where | What | Answers |
|---|---|---|
| API port, operations port | `GET /healthz` | Liveness. 200 while the process works. Neither process's depends on the database: restarting would not bring it back. A worker's turns 503 if its loop has not gone round for a minute, which means it is stuck; the loop never waits on the database longer than 20 s, so a slow database cannot cause that |
| API port, operations port | `GET /readyz` | Readiness. API: 200 if the database answers within 2 s and has exactly this release's migrations; 503 from the moment it starts to shut down. Worker: 200 if it reached the database in the last minute and is not stopping |
| Operations port | `GET /metrics` | Prometheus text format |
| API port, with a token | `GET /v1/status` | The same numbers as the state gauges below, as JSON, for a person without Prometheus |

The API's readiness does not depend on workers. Workers being down does not stop the API from answering: it keeps taking requests, and they wait in the queue. That is an alert (below), not a reason to take the API out of service.

### Request IDs

Every response carries `x-request-id`. A caller may send its own, of up to 64 letters, digits and `._:-`; any other value is replaced with a new one, so a header can never carry a link into a log. A sync or approval keeps the ID of the request that created it, and the worker writes it on every line about that job: `request` finds one request's lines in both processes. A request that joins a job already waiting, instead of creating one, is tied to it by the API's `job-queued` line, which names the job's ID. (A request replayed with the same `Idempotency-Key` gets the stored answer, and queues nothing.)

### Log fields

JSON, one line per event, on standard output. Every line has:

| Field | |
|---|---|
| `time` | ISO 8601, UTC |
| `level` | `debug`, `info`, `warn`, `error` |
| `service`, `component`, `version` | `rental-sync-service`; `api` or `worker`; the release |
| `worker` | The worker's ID (worker lines only) |
| `event` | What happened, as listed below |
| `msg` | A short human sentence |

| `event` | Level | Fields |
|---|---|---|
| `request` | `info`, `error` for 5xx | `request`, `method`, `route` (the pattern, such as `/v1/properties/:propertyId/sources`, never the URL), `status`, `ms` |
| `job-queued` | `info` | `request`, `job`, `source`, `created` (false if it joined a job already waiting) |
| `sync-attempt` | `info` if complete, else `warn` | `job`, `source`, `kind`, `try`, `request`, `result`, `failure` (a code), `httpStatus`, `issues` (codes), `changes`, `awaitingApproval`, `ms`, `nextAttemptAt` |
| `job-done` | `info` | `job`, `source`, `kind`, `try`, `request`, `result`, `changes`, `awaitingApproval`, `failure`, `ms`, and `released` for approvals; or `skipped: "disabled"` |
| `job-failed` | `warn`, `error` once it fails for good | `job`, `source`, `kind`, `try`, `request`, `err` (`name` and `code` only), `next` (`retry`, `failed`, `replaced` or `lost`), `ms` |
| `job-lease-lost`, `job-given-back` | `warn`, `info` | `job`, `source`, `kind`, `try` |
| `leases-expired` | `warn` | `jobs`: how many were taken back from workers that died |
| `worker-started`, `worker-stopped`, `worker-error` | `info`, `error` | `concurrency`; `err` |

What a line holds is chosen field by field where it is written: source IDs, codes and counts, never a link, a host, a token, an event's UID or summary, or an error's message (which can name a link). An error never becomes a line's `msg`, and no value is formatted into one, as a few of Fastify's own warnings would do with a URL. As a second guard, fields named `link`, `url`, `href`, `token`, `authorization`, `password`, `summary`, `description`, `uid`, `body`, `headers` or `query` are replaced with `[redacted]`. Tests plant links, tokens and a guest's name, run every failure path, and search every test's logs for them.

### Metrics

Each process counts what it did:

| Metric | Type | Labels |
|---|---|---|
| `rental_sync_http_requests_total` | counter | `method`, `route`, `status`. Unknown URLs count as `route="unmatched"` |
| `rental_sync_http_request_duration_seconds` | histogram | `method`, `route` |
| `rental_sync_sync_attempts_total` | counter | `result` (`complete`, `incomplete`, `rejected`, `unavailable`, `superseded`), `failure` (a fetch failure code, or `none`) |
| `rental_sync_sync_duration_seconds` | histogram | `result` |
| `rental_sync_jobs_claimed_total` | counter | `kind` (`sync`, `approve`) |
| `rental_sync_jobs_ended_total` | counter | `kind`, `end` (`done`, `retry`, `failed`, `replaced`, `lease-lost`, `given-back`) |
| `rental_sync_releases_opened_total` | counter | |
| `rental_sync_leases_expired_total` | counter | |
| `rental_sync_jobs_running` | gauge | |
| `rental_sync_worker_errors_total` | counter | `code` |
| `rental_sync_build_info` | gauge, always 1 | `component`, `version` |
| `process_*`, `nodejs_*` | | Memory, CPU, event loop lag, garbage collection |

The API also reads the state from the database at each scrape, so these are right however many workers run. If the database does not answer within 2 s, refused or simply silent, `rental_sync_database_up` is 0 and the rest are left out, rather than shown with old values. A reading that is stuck is not started again until it ends, so a stalled network holds one connection, not one per scrape:

| Metric | Labels |
|---|---|
| `rental_sync_database_up` | |
| `rental_sync_sources` | `freshness` (`current`, `incomplete`, `stale`, `never-read`): enabled sources |
| `rental_sync_source_last_complete_read_timestamp_seconds` | `source` |
| `rental_sync_source_consecutive_failures` | `source` |
| `rental_sync_nights_held` | `source`: nights from today (UTC) on |
| `rental_sync_releases_waiting` | `source` |
| `rental_sync_jobs` | `kind`, `status` (`queued`, `running`) |
| `rental_sync_queue_oldest_ready_seconds` | |
| `rental_sync_workers_alive` | |

With several API processes each reports the same state: use `max()` over them, not `sum()`. Labels are at most a source ID, never a URL, host, date or request ID: each new value is a new series, and some would be secrets.

### What to alert on

| Alert | PromQL | Why |
|---|---|---|
| No worker | `max(rental_sync_workers_alive) == 0` for 2 m | Nothing is read. Calendars go stale, and new bookings elsewhere are not blocked |
| Calendars going stale | `max(rental_sync_sources{freshness="stale"}) > 0` | A site has been unreadable for longer than its limit. Its nights stay held; new bookings there may be missed |
| Queue falling behind | `max(rental_sync_queue_oldest_ready_seconds) > 300` | Too few workers, or jobs stuck |
| Releases waiting | `max(rental_sync_releases_waiting) > 0` for 24 h | A person has nights to look at. Not urgent: nothing opens without them |
| Database away | `min(rental_sync_database_up) == 0` for 1 m | Everything waits |
| Jobs failing for good | `sum(increase(rental_sync_jobs_ended_total{end="failed"}[1h])) > 0` | A service failure, not a calendar one: look at the `job-failed` lines |
| Workers dying | `sum(increase(rental_sync_leases_expired_total[1h])) > 0` | A worker was killed or stalled mid-job |
| API errors | `sum(rate(rental_sync_http_requests_total{status=~"5.."}[5m])) / sum(rate(rental_sync_http_requests_total[5m])) > 0.01` for 5 m | More than 1% of requests fail |

The same rules, ready for Prometheus, are in [lab/prometheus/alerts.yml](lab/prometheus/alerts.yml), loaded and checked by the Docker lab.

A calendar that is down is not an alert on its own: sites go down, and the service waits and retries. It becomes one when it stays down long enough to be stale.

## The API

The routes, status codes, errors and examples are in [openapi.json](openapi.json), and at `/docs` on a running service. In short: sources under `/v1/properties/{property}/sources`, their blocks, releases, sync requests and history beneath each source, and availability and conflicts per property; and under `/v1/properties/{property}/calendars`, the calendars it publishes for booking sites, which sites download from `/calendars/{secret}.ics` without a token. Errors are problem documents (`application/problem+json`) with a stable `code`. Writes accept an `Idempotency-Key` header, except the two that return a calendar's secret link, which refuse one: a replayed answer would have to be stored, secret and all. Lists take `limit` and `cursor`. [LEARNING.md](LEARNING.md#4-milestone-2-the-rest-api) explains each choice.

Calendar links are write-only: no response, error or log line ever contains one. Block and release IDs are hashes, because the feed's own event IDs can name a guest.

## Published calendars

Each booking site imports one calendar from the service: the nights every *other* calendar of the property holds, never its own, as dates only (`SUMMARY:Not available`, no guest, source or reason). A night leaves it only after a person approves its release, as everywhere else. (A booking marked as a likely copy, below, is not in it to begin with.) When the service cannot be sure of the nights (the database is away, or a calendar that belongs in it has never been read) it answers 503, never an empty file, which a site would read as "everything is free".

The link's secret is shown once, stored only as a hash, never logged, and can be replaced (the events keep their IDs) or stopped. Event IDs come from the dates, so they stay the same between downloads, and the service recognises its own events when a site sends them back. For a site that copies what it imports under new IDs of its own, set `copiesImports` on its source: such copies are then marked, held, and never published, which stops two sites from keeping a cancelled stay alive between them in the cases the tests cover; some cases are not solved, and are listed there. [LEARNING.md](LEARNING.md#9-milestone-7-outbound-calendars-both-directions) explains each choice, and what is not solved.

**Known limitation:** a booking wrongly marked as a likely copy can be corrected only for its whole source today (turn `copiesImports` off), not one booking at a time. [proposals/0001-real-booking-verdict.md](proposals/0001-real-booking-verdict.md) proposes a narrow fix, not built.

This does not prevent double bookings: every site refreshes on its own schedule, so two guests can book the same night in the gap. The service then lists the clash under `/conflicts`, and keeps both blocked.

## Tests

They run against a real Postgres. With Docker running, the tests start a throwaway Postgres 17 container themselves and remove it afterwards. Or set `TEST_DATABASE_URL` to a server you can throw away: the tests create and drop databases in it. `TEST_POSTGRES_IMAGE` picks another image.

`npm run verify` type-checks, builds and tests, including the built process itself, every route against a real database, and searches every response and log line for links, tokens and guest details. Linting runs from the root (`npm run lint`), with the library's settings, in the library's CI.

`npm run lab:test` tests the Docker lab end to end, with the lab running; see [LAB.md](LAB.md#tests).

`test/failures.test.ts`, part of `npm test`, is the failure suite: every calendar fault in [src/lab/faults.ts](src/lab/faults.ts) read end to end over HTTPS, the database cut in the middle of reads, a worker cut off for good, 60 calendars on 4 workers under mixed faults, repeated requests, and a seeded random search for any way an unapproved release could open a night. Each compares every stored night before and after.

`test/two-way.test.ts` runs two simulated booking sites ([src/lab/platform.ts](src/lab/platform.ts)) against the real API and worker: bookings carried across, cancellations held until approved, loops through sites that re-export what they import, overlapping bookings made inside the delay, outages on both sides, and the secret links.

`npm run bench:library` times the library; `npm run lab:bench` runs load and fault drills against the running lab. Both write to `bench/results/`; [BENCHMARKS.md](BENCHMARKS.md) has the numbers, the machine and how to repeat them.

[LEARNING.md](LEARNING.md) explains the design, its costs, what can fail, and the ideas behind it.
