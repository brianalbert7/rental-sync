# Deploying the Rental Sync service

**Nothing is deployed.** This document says how the service would be deployed, what it would cost, and what must be reviewed first. Deploying it is a separate decision that needs its own approval. Until a security review says otherwise, the service is for synthetic calendars only: do not give a deployed copy real owners' calendar links.

Contents: [what runs](#what-runs) · [a release, step by step](#a-release-step-by-step) · [configuration and secrets](#configuration-and-secrets) · [published calendars](#published-calendars) · [option A: a container platform](#option-a-a-container-platform-and-managed-postgres) · [option B: one virtual machine](#option-b-one-virtual-machine-with-docker-compose) · [sizing](#sizing) · [what it would cost](#what-it-would-cost) · [backups and recovery](#backups-and-recovery) · [monitoring](#monitoring-in-production) · [before the first deployment](#before-the-first-deployment) · [what is not covered](#what-is-not-covered)

## What runs

One image, two long-running process types, one one-shot command, and Postgres. Nothing else: no queue, no cache, no shared disk.

| Process | Command | Listens on | Probes | How many | State |
|---|---|---|---|---|---|
| API | `node dist/main.js` | `$PORT` (3000); metrics on 9464 | `/healthz` (liveness), `/readyz` (readiness) | 2 or more, behind a load balancer | none |
| Worker | `node dist/worker.js` | metrics on 9465 only | `/healthz`, `/readyz` on 9465 | 1 or more | none |
| Migrate | `node dist/migrate.js` | nothing | exits 0 or 1 | once per release, before the new version starts | none |
| Postgres 17 | managed, or the official image | 5432, private network only | the platform's own | 1 primary (and a standby, for high availability) | everything |

Every process reads its settings from the environment or from files (`*_FILE`), logs JSON lines to standard output, stops cleanly on SIGTERM within `SHUTDOWN_TIMEOUT_MS`, and keeps nothing on local disk. So any copy can be stopped, moved or replaced at any time. Workers coordinate only through Postgres (`for update skip locked` and leases), so adding one needs no configuration.

## A release, step by step

1. **Build** the `runtime` target of [Dockerfile](Dockerfile) in CI, from a tagged commit, and push it to a private registry by digest. The base image is pinned by digest, so the build can be repeated.
2. **Scan** the image (for example with the registry's own scanner) and stop on a known critical vulnerability.
3. **Migrate**: run the image once with `node dist/migrate.js`, as a release job, with the database secret only. Migrations are numbered SQL files, each in its own transaction, never edited once committed. Two runs at once are safe: the second waits for the first, then has nothing to do.
4. **Roll the API**: start new copies, wait for `/readyz` 200, then send SIGTERM to the old ones. A stopping API refuses new connections and finishes requests in flight.
5. **Roll the workers**: same. A stopping worker gives its unfinished jobs back untouched; a worker that dies instead loses its jobs to another worker once their lease runs out (60 s).
6. **Check**: `rental_sync_database_up`, `rental_sync_workers_alive`, the queue's oldest ready job and the error rate (see [README.md](README.md#what-to-alert-on)).

**Database changes must work with the old and the new code at once**, since both run during a rollout. Add first, use in the next release, remove in a later one ("expand, then contract"). A release never edits or removes a migration.

**A gap to close before zero-downtime releases.** Today every process insists on *exactly* its own migrations: it refuses to start on a database that has a newer one, and the API's `/readyz` turns 503 as soon as one is applied. That strictness is right for a lab, where it catches a forgotten `migrate`, but in a rolling release it means the old API copies stop being ready the moment step 3 runs, before the new ones are up: a short outage of the API (the workers carry on). Two ways to close it, for the review before a real deployment:

- **Relax the check** to "every migration this release knows is applied; newer ones are allowed", which expand-only migrations make safe. Readiness would then fail only on a *missing* migration.
- **Or** run `migrate` and the API rollout in one short maintenance window, which at this scale (a few seconds) may be acceptable.

**Rolling back** means deploying the previous image. With the check relaxed as above, the previous code works with the newer, expanded tables. With today's check, a rollback across a migration is refused at start: safe (nothing is corrupted), but it has to be planned.

## Configuration and secrets

All settings are in the table under [Run it](README.md#run-it) in README.md. The secrets, and where a platform keeps them:

| Secret | What it is | Where it would live | Rotation |
|---|---|---|---|
| `DATABASE_URL` | Connection string with password | The platform's secret store, or the managed database's IAM authentication | Change the password, update the secret, restart. To avoid any gap, use the provider's rotation feature or two database roles that take turns (general practice; not built or tested here) |
| `LINK_KEYS` | AES-256 keys, by version, that encrypt calendar links | A key-management service (KMS) or the secret store; never in an image or repository | Add a new version, deploy, run `node dist/reencrypt.js`, then remove the old version |
| `API_TOKEN_HASHES` | SHA-256 hashes of API tokens (not the tokens) | The secret store | Add the new hash, give the client its token, remove the old hash: several are accepted at once |

Each can be given as a file instead (`DATABASE_URL_FILE` and so on), which is how most platforms mount secrets. Setting both forms is refused at start.

**Lab settings must not reach production.** `LAB_CALENDAR_HOST` and `LAB_CALENDAR_CA_FILE` exist only for the Docker lab. A deploy check should fail if either is set.

## Published calendars

Booking sites download the calendars the service publishes (`GET /calendars/{secret}.ics`, milestone 7) from the internet, without a token: the secret in the path is the credential. The rest of the API need not be public. So:

- **Two kinds of traffic.** Route `/calendars/` from the internet; keep `/v1`, `/docs` and `/openapi.json` reachable only by the clients that need them (an allowlist, a private network or an identity-aware proxy). The service itself makes no difference between them, so this is the load balancer's job.
- **Access logs.** Load balancers, proxies and CDNs log whole URLs by default, and these URLs are secrets. Turn path logging off for `/calendars/`, or log the route only. The service's own logs never hold them (tested), but it cannot see what sits in front of it.
- **No caching on the way.** Answers say `Cache-Control: no-store`; a CDN must honour it, or one site's calendar could be served from a cache after its link was stopped.
- **HTTPS only**, since the secret travels in every request. Sites accept `https` links.
- **Flood protection at the edge.** A wrong secret costs one indexed lookup, and 256-bit secrets cannot be guessed, but a flood of requests is still load: rate-limit `/calendars/` per client address at the load balancer.
- **If a link leaks**, replace it (`POST /v1/properties/{p}/calendars/{id}/link`) and give the site the new one. The old one stops at once; the events keep their IDs.
- **One calendar per site, with the right destination.** A calendar made with `destination: null` is sent every night, so giving it to a site the service also reads sends that site its own bookings, the loop decision 16 exists to prevent. The API cannot tell; whoever hands out links must.
- **`copiesImports`** stays off unless a site is known to re-export what it imports under new IDs. Whether Airbnb or Vrbo do is not confirmed; check with a test listing before turning it on.
- **Watch `lastServedAt`.** A calendar a site has not downloaded for a day means the site stopped refreshing, or was given the wrong link: the other sites' bookings are not reaching it.

The `outbound_calendars` table holds only hashes, so a database backup holds no working link.

## Option A: a container platform and managed Postgres

For example AWS ECS on Fargate with RDS, Google Cloud Run with Cloud SQL, or Azure Container Apps with Azure Database for PostgreSQL.

```
 Internet ──TLS──► load balancer ──► API ×2 ─┐
                                              ├──► managed Postgres 17 (private subnet)
                   (no inbound)     worker ×1 ┘          ▲
                                       │                 │ backups, point-in-time recovery
                                       └──► calendar sites (outbound HTTPS only)
```

- **API** as a service with at least two copies behind the platform's load balancer, which ends TLS. Readiness on `/readyz`; liveness on `/healthz`.
- **Worker** as a second service from the same image, with no inbound traffic at all. One copy is enough for thousands of calendars (see [sizing](#sizing)); a second is for availability, not speed.
- **Migrate** as a one-off task in the release pipeline.
- **Postgres** managed, private network only, with automatic backups and point-in-time recovery. The service uses no extensions.
- **Network rules**: the database accepts connections only from the two services; the worker needs outbound HTTPS to the calendar sites and nothing else; the operations ports (9464, 9465) are reachable only by the metrics collector.
- **Good for**: no servers to patch, rolling deploys and restarts handled by the platform, managed backups. **Costs**: more per month than a VM at this size, and each provider's own way of doing IAM, networking and secrets.

**Cloud Run, specifically**: the worker must not scale to zero and must keep its CPU allocated between requests, since it works on a timer, not on requests. Without that, the schedule stops.

## Option B: one virtual machine with Docker Compose

The Docker lab, without its lab parts: one VM runs the API, the workers and Postgres with Compose.

- Start from [compose.yaml](compose.yaml): keep `postgres`, `migrate`, `api`, `worker`; remove `bookings`, `seed`, `demo`, `grafana` and the lab settings; replace the `setup` step with secrets written once by an operator (or fetched from a secret store at boot).
- Put a reverse proxy in front of the API for TLS (Caddy or nginx with Let's Encrypt). Publish only 443; keep 3000 on `127.0.0.1`.
- A host firewall allowing only 22 (from known addresses) and 443.
- Backups: a nightly `pg_dump` (or continuous WAL archiving) copied **off the machine**, with retention and a tested restore (see below).
- Unattended security updates for the OS; Docker images updated through a reviewed change, not automatically.
- **Good for**: cheapest, simplest, the same files as the lab. **Costs**: one machine is one point of failure; patching, backups and disk space are the operator's job; a restore takes as long as copying the backup back.

## Sizing

From [BENCHMARKS.md](BENCHMARKS.md), measured on the Docker lab: one worker with two jobs at once drains thousands of calendars in well under the time each calendar is read again. Real booking sites refresh their calendar exports every 30 minutes to 3 hours, so reading each calendar every 30 to 60 minutes is the useful rate:

| Calendars | Reads per second needed (every 30 min) | Enough |
|---|---|---|
| 1,000 | 0.6 | 1 worker, 0.25 vCPU, 512 MB |
| 10,000 | 5.6 | 1 worker, 0.5 vCPU, 512 MB; 2 for availability |
| 100,000 | 56 | 2–4 workers; measure first, as the calendar sites' response times then dominate |

The API is light: a few requests per second per client. Postgres needs little: about 2 KB of blocks and a few KB of history per calendar, so 10,000 calendars fit in well under 1 GB, plus history (a retention job would trim attempts older than, say, 90 days; it is not written yet).

The limit that matters first is not CPU. It is the calendar sites: how fast they answer, how often they rate-limit, and how often they refresh. The service backs off on 429 and `Retry-After` by design.

## What it would cost

Rough monthly prices for the smallest sensible setup, looked up in December 2026 from the providers' and price trackers' pages. They change often: check each provider's calculator before deciding. Data transfer, VAT and taxes are extra.

| Setup | Parts | Roughly per month |
|---|---|---|
| **B. One VM** (Hetzner) | CX23 (2 vCPU, 4 GB) running everything, plus off-site backup storage | about €6–10 |
| **B. One VM** (DigitalOcean) | 2 GB droplet, plus backups | about $15–20 |
| **A. Small managed** (DigitalOcean) | App Platform or a droplet for API and worker, plus managed Postgres (from about $15) | about $30–45 |
| **A. AWS** | Fargate: 2 API tasks and 1 worker at 0.25 vCPU / 0.5 GB (about $9 each when always on), RDS `db.t4g.micro` (about $12 plus storage and backups), and an Application Load Balancer (about $16–20 plus usage) | about $60–80 |
| **A. AWS, highly available** | As above with RDS Multi-AZ (about twice the database) and a second worker | about $90–120 |

Monitoring adds nothing if Prometheus and Grafana run on the same VM, or a free tier of a hosted service at this size; a managed Prometheus is priced per sample and stays small here.

Sources for the prices: [AWS Fargate pricing](https://aws.amazon.com/fargate/pricing/), [Amazon RDS for PostgreSQL pricing](https://aws.amazon.com/rds/postgresql/pricing/), [db.t4g.micro on Bytebase](https://www.bytebase.com/dbcost/rds/instance/db.t4g.micro/), [DigitalOcean managed databases](https://www.digitalocean.com/pricing/managed-databases), [Hetzner's 2026 price adjustment](https://docs.hetzner.com/general/infrastructure-and-availability/price-adjustment/).

## Backups and recovery

The database holds the one thing that protects owners: which nights are blocked, and which releases wait for a person. Losing it would not open nights at the booking sites, but the service would start again with nothing held, and every release would have to be found again.

| | Target | How |
|---|---|---|
| Recovery point (data that may be lost) | 5 minutes on option A; 24 hours on option B with nightly dumps, or minutes with WAL archiving | Managed point-in-time recovery; `pg_dump` or WAL archiving off the machine |
| Recovery time | Under an hour | Restore into a new database, run `migrate` (it has nothing to do on a current backup), point the services at it |
| Restore drill | Every quarter, and after every schema change | Restore the latest backup into a scratch database and run the service's checks against it |

After a restore to an earlier point, the next reads bring every calendar up to date: new bookings are blocked again at once, and nights the calendars no longer show wait for approval as usual. Nothing opens by itself.

The encryption keys must be backed up separately from the database, and kept as carefully: a backup without its keys cannot read a single link, and that is the point.

## Monitoring in production

The service already exposes what is needed ([README.md](README.md#operations)):

- **Metrics**: Prometheus scrapes 9464 and 9465. The rules in [lab/prometheus/alerts.yml](lab/prometheus/alerts.yml) go unchanged into production, routed by an Alertmanager to whoever is on call.
- **Logs**: JSON lines from standard output into the platform's log store, kept for 30 days. They never hold a link, a token, a guest's name or an event ID, and every test checks that.
- **Probes**: liveness never checks the database, so a slow database does not cause every process to be restarted at once; readiness does.
- **Dashboards**: [lab/grafana/dashboards/rental-sync.json](lab/grafana/dashboards/rental-sync.json) imports into any Grafana.

## Before the first deployment

A checklist for the review that a real deployment needs. Each line is a decision, not just a task.

- [ ] **Who may call the API**, how tokens are issued, delivered and revoked, and whether one token per client is enough.
- [ ] **Where the link keys live** (KMS), who can read them, and the tested rotation procedure.
- [ ] **TLS** in front of the API; HSTS; no plain HTTP.
- [ ] **Network**: the database private; the worker's outbound traffic limited to HTTPS (the library already refuses private and local addresses at every connection, and an egress firewall adds a second layer).
- [ ] **Rate limiting** at the load balancer, per token, and per address for `/calendars/`.
- [ ] **Copy marks**: decide on [proposal 0001](proposals/0001-real-booking-verdict.md) (a per-booking "real booking" verdict) before turning `copiesImports` on for any real site.
- [ ] **Published calendars**: `/calendars/` the only public path, its URLs kept out of every access log on the way, no caching (see [published calendars](#published-calendars)).
- [ ] **Backups** configured, copied off the machine, and one restore tested.
- [ ] **Alerts** routed to a person, with a short runbook per alert.
- [ ] **Data retention**: how long attempts and request history are kept, and a job that trims them.
- [ ] **Dependency updates**: a schedule, with the 7-day cooldown for new releases.
- [ ] **Lab settings** absent, enforced by the deploy pipeline.
- [ ] **Privacy**: what owners are told about how their calendar links are stored, and how to remove them (removing a source deletes its encrypted link).
- [ ] **Load test** against the real platform with synthetic calendars before any real one, using `npm run lab:bench`'s approach.

## What is not covered

- Multi-region or active-active setups: a single primary database is the design, and the right one at this size.
- Kubernetes manifests: the same ideas apply (Deployments for API and worker, a Job for migrate, probes, Secrets), but Compose and a container platform cover the useful cases here.
- A published image: none exists, by decision S6. Publishing one would be its own approval.
