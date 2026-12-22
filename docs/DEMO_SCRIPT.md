# Demo script

Two versions: a **2-minute** one for recruiters and non-engineers, with nothing to install, and a **7-minute** one for engineers, run live on the Docker lab. Everything shown is synthetic: made-up sites, made-up properties, no real calendars or guests.

Say early, and plainly: *"This is a portfolio project. It runs locally and in CI against simulated booking sites. It is not deployed and has no users."*

---

## The 2-minute version (browser only)

**Open:** the [guided demo](https://brianalbert7.github.io/projects/rental-sync/demo/).

| Time | Show | Say |
|---|---|---|
| 0:00 | Scene 1, before playing it | "If you rent a house on Airbnb and Vrbo, the two sites keep each other in sync by swapping calendar files. When that goes wrong, you either sell the same night twice or turn away a real guest. I designed and built, with an AI coding assistant, the piece in the middle that decides what to believe." |
| 0:25 | Play scene 1: a new booking | "A new booking blocks the nights straight away. Note the check-out day stays free: that's a classic off-by-one." |
| 0:45 | A broken feed (sign-in page or a 503) | "Here the site sends back a login page instead of a calendar. A naive sync sees 'no bookings' and reopens every night. Mine changes nothing and says why." |
| 1:10 | A cancellation | "When a booking disappears, it is not reopened automatically. It becomes a question for a person, tied to those exact nights. Reopening by mistake is the expensive error, so it's the one that needs a human." |
| 1:35 | Sites that copy each other | "Sites also copy each other's blocks, which can keep a cancelled stay alive for ever. It recognises its own events coming back, so the loop can't keep a cancelled stay open on its own." |
| 1:50 | Close | "Behind this demo there's a backend service with a REST API, a Postgres job queue, monitoring, and a failure suite (18 kinds of broken calendar, a database outage, a killed worker) that never once reopened a booked night, on simulated sites. Happy to walk an engineer through it." |

---

## The 7-minute version (live, for engineers)

**Before the call** (about 3 minutes, once): Docker Desktop running, then:

```bash
git clone https://github.com/brianalbert7/rental-sync && cd rental-sync/service
docker compose --profile grafana up --build --wait
docker compose run --rm demo new-booking     # warms things up
```

Have three tabs open: the [architecture diagram](images/architecture.svg), Grafana at http://127.0.0.1:3001 (Rental Sync dashboard), and the API docs at http://127.0.0.1:3000/docs.

| Time | Do | Say |
|---|---|---|
| 0:00 | Architecture diagram | "A pure TypeScript library makes every decision: no clock, network or database. Around it, a Fastify API and workers share Postgres, which is also the job queue. I deliberately didn't add Redis: at a few reads a second, row locks with `SKIP LOCKED` are enough, and the job result commits in the same transaction as the data." |
| 0:45 | API docs tab | "OpenAPI 3.1 generated from the same schemas that validate requests. Errors are RFC 9457 problem documents with stable codes. Writes take an `Idempotency-Key`. Calendar links are encrypted at rest; tokens are stored hashed." |
| 1:30 | `docker compose run --rm demo outage` | "Now the Booking.com calendar starts answering 503." |
| 2:00 | Grafana: *Consecutive failures*, *Nights held* | "Failures climb, the calendar goes stale if it lasts, and the nights held don't move. A failed read never reopens anything." |
| 2:30 | `docker compose run --rm demo recover` | "It recovers on the next read, with no restart." |
| 2:50 | `docker compose run --rm demo cancellation` | "A guest cancels on Vrbo. The nights stay closed, and a release waits in the API for approval. The approval names exact nights: if the next read changes them, the old approval opens nothing." |
| 3:40 | `docker compose run --rm demo two-way` | "Now both directions. Each site gets its own calendar from the service, behind a secret link: dates only, 'Not available', never the site's own bookings. A Vrbo guest tries nights sold on Airbnb, and the made-up Vrbo refuses." |
| 4:30 | [two-way diagram](images/two-way.svg) | "Loops are stopped three ways. And if the service isn't sure, say the database is down, it answers 503 rather than an empty file, because a site reads an empty file as 'all free'." |
| 5:15 | [BENCHMARKS.md](../service/BENCHMARKS.md), the fault table | "The failure suite: 18 calendar faults, a 60-second database stop, and a worker killed with SIGKILL. Zero nights opened, zero saved attempts lost. The worker kill is the honest trade-off: its jobs wait for the 60-second lease." |
| 6:00 | `service/proposals/0001-real-booking-verdict.md` | "And a limitation I found and wrote up rather than hid: the copy detector can mark a real booking as a copy. Here's a narrow proposed fix, not built yet." |
| 6:40 | Close | "What I'd want to talk about: how you decide what to trust from systems you don't control, and how to test a safety rule from the outside." |

**Afterwards:** `docker compose down -v` removes everything, data included.

### If something goes wrong live

- **A command hangs:** another terminal, `docker compose ps`. The workers poll every 2 s, so the next read may take a few seconds.
- **Grafana is empty:** set the time range to the last 15 minutes; Prometheus scrapes every 10 s.
- **Docker is not available:** use the 2-minute version and the committed screenshots in the [README](../README.md).

## Likely questions

| Question | Short, accurate answer |
|---|---|
| "Is it in production?" | "No. The library is public and tested, the service is a reference implementation run only locally and in CI. I'm observing real calendars read-only to check my assumptions before any integration." |
| "Does it prevent double bookings?" | "No, and it can't: sites refresh on their own schedule. It narrows the window, never makes it worse by reopening nights, and reports conflicts." |
| "Why not Kafka or Redis?" | "Load is tiny: 5,000 calendars every 30 minutes is under 3 reads a second. Postgres gives atomic job-plus-data commits and one less system to run." |
| "What happens if a worker dies mid-job?" | "Its lease expires after 60 s and another worker takes the job. If the first one was only paused and wakes up, its write is refused by a fencing token." |
| "What was the hardest bug?" | "In review: a booking wrongly marked as a copy could stay hidden from other sites for ever after the setting was turned off. The fix and a test that fails without it are in milestone 7." |
| "Did you use AI?" | "Yes: I used Claude Code to write most of the code and tests, and the commits say so. I set the requirements and safety rules, approved each design decision, and had every milestone reviewed by a separate AI agent before pushing. Ask me about any part." (Adjust to what you actually did.) |
