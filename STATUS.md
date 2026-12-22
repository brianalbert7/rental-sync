# Status

**20 December 2026. Phase 5 started; nothing on npm. Real Airbnb and Vrbo feeds are read once a day for at least a week before any provider behaviour is relied on.**

| Feature | State |
|---|---|
| Download and import calendars | Done |
| Normalise to unavailable ranges | Done |
| Sync without duplicates | Done |
| Detect and report conflicts | Done |
| Changed and removed events | Done. Every release needs approval |
| Scheduled sync | Done. The host supplies the timer |
| Retries and recovery | Done |
| Stale feed detection | Done |
| History | Done |
| Several properties and sources | Done |
| Storage | In-memory and SQLite |
| Provider adapters | Not started: needs real feeds |
| Ready-made approval rule | Not started |
| Outbound calendars | Done. The host serves them |
| Loop prevention | Done, and tested with simulated sites only, including a made-up site over local HTTPS |
| Stays copied by hand between sites | Tested: each copy stays its own block. Linking them is not built |
| Release workflow, API and privacy checks | The checks run in CI. The release workflow is rehearsed locally, never run on GitHub |
| Interactive demo | Done: `npm run demo` |
| Reference service (`service/`) | All 8 milestones done, nothing deployed. Milestone 8: a case study, a demo script, a code guide, architecture diagrams and dashboard screenshots ([docs/](docs/)); a known limitation written up with a proposed fix ([proposal 0001](service/proposals/0001-real-booking-verdict.md)). Milestone 7: calendars published for each booking site (dates only, never a site's own nights, 503 instead of an empty file, secret links stored as hashes), tested in both directions against two simulated booking sites with loops, overlaps, cancellations and outages; a failure suite (every calendar fault end to end, database cuts, killed workers, repeated requests, and a seeded random search for unapproved releases), benchmarks with recorded results ([BENCHMARKS.md](service/BENCHMARKS.md)) and a deployment guide (nothing deployed); a Docker Compose lab (`docker compose up --wait` starts the API, two workers, Postgres, Prometheus, optional Grafana and a made-up booking site, with secrets made at start and every container locked down, tested end to end in CI); structured JSON logs with request IDs that follow a request into the worker, liveness and readiness probes, and Prometheus metrics; workers that sync on a schedule from a Postgres job queue, with leases, fencing, retries and safe approvals; a REST API with token authentication, idempotency keys and Swagger documentation; Postgres storage with migrations and encrypted links |

## Known limits

- Real Airbnb and Vrbo feeds have been read only by hand, with `inspect-feed`, starting 20 December 2026. Whether their event IDs stay the same over time is not yet known. One public Google calendar has also been read.
- `echoes` is wrong for owners who copy bookings by hand, and two sites linked directly in both directions can loop without this library. See decision 18.
- CI passes on GitHub. The release workflow has not run there.
- Repeating events are reported, not expanded.
- Past blocks and old attempts are kept until the host deletes them.
- A file that is valid but has lost events in the middle looks complete. The lost events become release proposals, so nothing opens by itself.
- Telling a copy from a real clash is a guess based on timing. Both are always reported. See decision 18 in [ARCHITECTURE.md](ARCHITECTURE.md).
- A site that serves an old copy of its own calendar looks current.
- Downloads ignore proxy settings.

Not on npm, not deployed, and not used by any application.
