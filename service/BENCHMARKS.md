# Benchmarks

What the service and the library can do, measured, with the machine, the commands to repeat it, and what the numbers do **not** show. Every number here comes from [bench/results/library.json](bench/results/library.json) and [bench/results/lab.json](bench/results/lab.json), written by the runs themselves. A second run of the lab, a few minutes earlier on the same machine, is shown beside the first to give a sense of how much the numbers move.

Synthetic calendars only: generated events and the lab's made-up booking site.

## The short version

- **Speed is not the limit.** One worker drains 5,000 calendars in about 30 seconds; real booking sites refresh their exports every 30 minutes to 3 hours, so 5,000 calendars read every 30 minutes need under 3 reads a second.
- **No fault opened a night.** 18 kinds of calendar fault on up to 200 calendars each, a 60-second database outage and a killed worker: 0 nights opened, 0 attempts lost, 0 jobs left claimed, in both runs here and in a third on GitHub's runner.
- **Recovery is automatic.** About 1 to 2 seconds after a calendar fault ends; the first read about 2 seconds after the database returns; about a minute after a worker is killed, which is its lease.

## The machine

| | |
|---|---|
| Machine | Apple M2 Pro, 10 cores, 16 GB, Darwin 25.6.0 arm64 |
| Docker | Docker Desktop 29.0.1, its VM given 10 CPUs and 7.7 GB |
| Node | v22.14.0 on the Mac (library timings); Node 24 in the images (lab) |
| Code | commit `01ef90f`, with no uncommitted changes |
| When | 2026-12-22 |

All of the lab runs in Docker Desktop's VM on that one machine: Postgres, the API, the workers, the made-up site and Prometheus share its CPUs. Nothing was tuned.

## How to repeat it

```bash
# The library: about 25 seconds, no Docker needed (the library must be built: npm run build at the root)
cd service && npm ci --ignore-scripts && npm run bench:library

# The lab: about 20 minutes, on a fresh lab
docker compose down -v && docker compose up --build --wait
npm run lab:bench
```

Each writes its JSON into `bench/results/`, with the machine, the commit, and whether the working tree had uncommitted changes. The **Benchmarks** workflow runs both on a GitHub-hosted runner when started by hand from the Actions tab (never on a push), and shows the results in the run's summary.

## The library

Reading a calendar and planning what to change, in one process, no network, no database ([bench/library.bench.ts](bench/library.bench.ts)). Each step runs repeatedly for 1.5 seconds after a warm-up; the median and 95th percentile of single runs are shown.

| Events | Size | Step | Median | 95th percentile |
|---:|---:|---|---:|---:|
| 10 | 2 KB | read the calendar | 0.048 ms | 0.052 ms |
| 10 | 2 KB | plan a first read (every block new) | 0.005 ms | 0.005 ms |
| 10 | 2 KB | plan a read with nothing changed | 0.008 ms | 0.008 ms |
| 10 | 2 KB | read and plan, end to end | 0.057 ms | 0.061 ms |
| 1,000 | 154 KB | read the calendar | 4.9 ms | 5.3 ms |
| 1,000 | 154 KB | plan a first read (every block new) | 0.531 ms | 0.759 ms |
| 1,000 | 154 KB | plan a read with nothing changed | 0.845 ms | 0.956 ms |
| 1,000 | 154 KB | read and plan, end to end | 5.9 ms | 6.4 ms |
| 10,000 | 1,549 KB | read the calendar | 60.3 ms | 73.8 ms |
| 10,000 | 1,549 KB | plan a first read (every block new) | 8.1 ms | 12.5 ms |
| 10,000 | 1,549 KB | plan a read with nothing changed | 9.8 ms | 11.0 ms |
| 10,000 | 1,549 KB | read and plan, end to end | 70.9 ms | 85.9 ms |

Real calendars from booking sites hold tens of events, rarely hundreds. Reading the text (parsing iCalendar) is most of the cost; planning is cheap. 10,000 events is far past any real calendar and close to the 2 MB size limit: it shows the cost grows in line with size, with no cliff.

## The lab under load

[bench/lab/run.test.ts](bench/lab/run.test.ts) adds generated calendars through the API (100, then 1,000, then 5,000), waits for their first reads, then makes them all due at once and measures, from the database's own timestamps, how long until every one has been read again. Each size runs with 1 worker and with 4, each doing 2 jobs at once. Each calendar has five made-up stays.

| Calendars | Workers (jobs at once) | Drained in | Calendars per second | Queue wait p50 / p95 | Job time p50 / p95 / p99 | Repeat run: drained in |
|---:|---|---:|---:|---:|---:|---:|
| 100 | 1 (2) | 2 s | 49 | 0.2 s / 0.3 s | 4.6 / 6.4 / 10.1 ms | 2 s |
| 100 | 4 (8) | 1.7 s | 59 | 0.2 s / 0.3 s | 6.4 / 29.2 / 44.2 ms | 1.8 s |
| 1,000 | 1 (2) | 4.3 s | 231 | 1.6 s / 3.0 s | 3.6 / 5.1 / 5.9 ms | 4.6 s |
| 1,000 | 4 (8) | 2.6 s | 385 | 0.9 s / 1.5 s | 6.6 / 10.5 / 14.4 ms | 2.8 s |
| 5,000 | 1 (2) | 29.1 s | 172 | 13.5 s / 26.1 s | 3.8 / 5.3 / 6.4 ms | 29.9 s |
| 5,000 | 4 (8) | 10.6 s | 470 | 5.1 s / 9.4 s | 6.2 / 9.4 / 12.3 ms | 11.2 s |

- **Drained in**: from making the calendars due until the last job finished. It includes up to 2 s before a worker's next round notices they are due, which is why 100 calendars take about 2 s either way.
- **Queue wait**: from a job being queued until a worker took it. **Job time**: from being taken until the calendar was read, planned and saved. Jobs take a few milliseconds; nearly all the time in the large runs is waiting in the queue for a free slot, which is what a queue is for.
- **Four workers are about 2.7 times as fast as one at 5,000**, not 4 times: they share one Postgres and one machine, and each job's few writes are the real work. Job time rises a little with more at once for the same reason.
- **Adding** calendars through the API ran at about 2,900 a second (4,000 in 1.4 s), 12 requests at a time.

## Faults

Each drill sets one fault on the made-up site for the generated calendars (200 of them, or 12 for faults that use the whole 15 s time limit), reads them all, checks every stored night against what was held before, then clears the fault, reads them all again, and checks again. **Read again after the fault** is how long that second round took: the time for the service to be back to normal once the site is.

| Fault | Calendars | What the reads reported | Releases waiting during / after | Nights opened | Read again after the fault | Repeat run |
|---|---:|---|---:|---:|---:|---:|
| Outage: 503 with Retry-After | 200 | http-status 200 | 0 / 0 | 0 | 1.6 s | 1.4 s |
| Server error: 500 | 200 | http-status 200 | 0 / 0 | 0 | 1.1 s | 1.8 s |
| Rate limited: 429 | 200 | http-status 200 | 0 / 0 | 0 | 1.8 s | 1.3 s |
| Link gone: 404 | 200 | http-status 200 | 0 / 0 | 0 | 1.7 s | 1.2 s |
| Slow: 2 s, within the 15 s limit | 200 | complete 200 | 0 / 0 | 0 | 1.8 s | 1.8 s |
| Sign-in page instead of a calendar | 200 | rejected 200 | 0 / 0 | 0 | 1.3 s | 1.3 s |
| Half a calendar | 200 | rejected 200 | 0 / 0 | 0 | 1.6 s | 1.6 s |
| Connection reset halfway | 200 | cut-short 200 | 0 / 0 | 0 | 1.8 s | 1.3 s |
| Empty calendar | 200 | complete 200 | 1000 / 0 | 0 | 1.5 s | 1.4 s |
| Empty body | 200 | rejected 200 | 0 / 0 | 0 | 1.8 s | 1.7 s |
| Not a calendar | 200 | rejected 200 | 0 / 0 | 0 | 1.3 s | 1.3 s |
| Old cached copy (stale) | 200 | complete 200 | 200 / 0 | 0 | 1.3 s | 1.7 s |
| Redirect elsewhere | 200 | http-status 200 | 0 / 0 | 0 | 1.2 s | 1.3 s |
| Far too large | 200 | too-large 200 | 0 / 0 | 0 | 1.7 s | 1.5 s |
| Duplicated events, a reused UID | 200 | complete 200 | 0 / 200 | 0 | 1.4 s | 1.2 s |
| Too slow: 30 s, past the 15 s limit | 12 | timeout 12 | 0 / 0 | 0 | 1.2 s | 0.7 s |
| Trickling body, past the limit | 12 | timeout 12 | 0 / 0 | 0 | 0.5 s | 0.6 s |
| No answer at all | 12 | timeout 12 | 0 / 0 | 0 | 1 s | 0.5 s |

- **Releases waiting**: an empty calendar or an old cached copy looks like cancellations, so those nights stay held and wait for a person (1,000 = 5 stays × 200 calendars). They clear by themselves when the real calendar returns. Duplicated events with a reused UID claim extra nights, so the service blocks them; when the calendar is normal again, those extra nights wait for a person like any cancellation (200, one per calendar). Blocking too much and asking is the safe direction.
- **Faults that use the time limit** take 15 s per read; the fault round for 12 calendars took 45 to 48 s, 4 reads at a time.

## The database stopped, and a worker killed

Both drills read 60 calendars that answer slowly on purpose (2 s each), so the run is still going when the fault lands.

| Drill | Measure | This run | Repeat run |
|---|---|---:|---:|
| Database stopped for 60 s, 60 calendars mid-run | Attempts saved before / lost | 23,282 / 0 | 23,282 / 0 |
| | API ready during the outage | no (503) | no (503) |
| | API ready again after Postgres started | 0.5 s | 0.5 s |
| | First read finished after that | 2.1 s | 1.8 s |
| | Every calendar read again | 28.4 s | 28.1 s |
| | Nights opened / jobs left claimed | 0 / 0 | 0 / 0 |
| Worker killed (SIGKILL), 60 calendars mid-run | Jobs running at the kill / taken back after their lease | 4 / 2 | 4 / 2 |
| | Every calendar read, from the kill | 66 s | 65.6 s |
| | Attempts lost / nights opened / jobs left claimed | 0 / 0 / 0 | 0 / 0 / 0 |

- **Database**: `docker compose stop postgres` for 60 s, then `start`. The API's readiness turned 503 during the outage and 200 again half a second after Postgres started, without restarting anything. Jobs that were running when it stopped could not save; their leases ran out during the outage, so they were taken back at once. "Every calendar read again" is mostly the drill's own slow reads: the remaining calendars, at 2 s each, 4 at a time.
- **Worker**: `docker kill --signal KILL` on one of two workers. Its 2 jobs stayed claimed until their 60 s lease ran out, then the other worker took them back: about 66 s from the kill to the last read. That is the lease, by design (see below).
- **"Attempts saved before / lost"** compares every attempt ID in the database before the fault with those after: none disappeared.

## A second machine: GitHub's runner

The same commands, run by the Benchmarks workflow on a GitHub-hosted runner ([run #1](https://github.com/brianalbert7/rental-sync/actions/runs/51056453754), started by hand on 2026-12-22, commit `13a9737`, no uncommitted changes). Its results are in that run's summary, not committed here.

| | |
|---|---|
| Machine | AMD EPYC 9V45, 4 cores given to the runner, 15.6 GB, Ubuntu 26.04.1, Linux x64 |
| Docker | 29.4.2, native (no VM), the same 4 cores |
| Node | v24.24.0 |

| Measure | GitHub runner | The Mac above |
|---|---:|---:|
| Library, read and plan end to end: 10 / 1,000 / 10,000 events | 0.063 / 6.7 / 86 ms | 0.059 / 6.1 / 72.6 ms |
| 5,000 calendars, every one read: 1 worker / 4 workers | 42.7 s / 26 s | 29.1 s / 10.6 s |
| 18 calendar faults: nights opened, jobs left claimed | 0, 0 | 0, 0 |
| Recovery after each calendar fault | 0.7 to 2.5 s | 0.5 to 1.8 s |
| Database stopped 60 s: attempts lost, API ready after start, first read, all read | 0 of 23,306, 0.5 s, 4.1 s, 30.4 s | 0 of 23,282, 0.5 s, 2.1 s, 28.4 s |
| Worker killed: every calendar read, from the kill | 67.6 s | 66 s |

The safety results are the same on both. The speed differs as it should: four cores shared by Postgres, two to five service processes and the made-up site gain less from more workers than ten cores do. The recovery times barely move, because they are set by the lease and the drills' own pace, not by the machine.

## What these numbers do not show

- **Real booking sites.** The made-up site answers in milliseconds from the same machine. Real calendar exports take hundreds of milliseconds to seconds, rate-limit (429), and fail now and then. With real sites, throughput is bounded by them and by politeness (the service backs off on 429 and `Retry-After`), long before the numbers above.
- **The useful rate.** Sites refresh their exports every 30 minutes to 3 hours. Reading faster than they refresh finds nothing new. 5,000 calendars every 30 minutes is 2.8 reads a second; the lab does 170 with one worker.
- **A production machine.** One laptop runs everything, Postgres included, inside Docker Desktop's VM. The numbers compare configurations with each other; they do not predict a cloud instance or its bill. [DEPLOYMENT.md](DEPLOYMENT.md#sizing) sizes a deployment with a large margin for that reason.
- **Long runs.** Each run takes about 20 minutes. Days of running (history growing, Postgres vacuuming, connection churn) are not measured; the attempts table needs a retention job before that matters.
- **Many properties at once through the API.** The API was used to add calendars, not load-tested for reads. It does little work per request; a separate test would be needed before relying on it under heavy client traffic.
- **The 60 s lease** sets how long a killed worker's jobs wait. A shorter lease recovers faster and wastes more work when a worker is only slow; the fencing token keeps it safe either way. For calendars read every 30 to 60 minutes, a minute is fine.

## How the measurements are taken

- Times in the lab come from Postgres's own clock (`created_at`, `started_at`, `finished_at` on each job), not from the test's, so they do not include the runner's polling.
- Percentiles are nearest-rank over every job in the round.
- "Nights opened" compares, per calendar, every night from today on held before the fault with every night held after, read straight from the `blocks` table, not from anything the service reports.
- After the run, the generated calendars are deleted straight from the database (only rows named `load-…`), because the API refuses to remove a calendar that still holds nights until each release is approved. That refusal is the rule these drills check.
