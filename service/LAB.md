# The Docker lab

The whole service on one machine: the API, two workers, Postgres, Prometheus and, if you like, Grafana, reading calendars from a **made-up booking site** that serves synthetic calendars over HTTPS. One command starts it. There is no `.env` file to write and no secret in git: a setup step makes them.

Everything here runs locally. Nothing is deployed, nothing is pushed to a registry, and nothing costs money. No real calendar is read, and none can be: in lab mode the workers refuse every calendar host but the made-up booking site (`host-not-allowed`), and every name, UID and date on it is invented.

## Start it

You need Docker Desktop (or Docker Engine 26 and Compose 2.23, or newer), and about 1.5 GB of disk for the images, 2.5 GB with Grafana.

```bash
git clone https://github.com/brianalbert7/rental-sync.git
cd rental-sync/service
docker compose up --build --wait
```

The first run builds the image, which takes a few minutes. After that, `up` takes about 20 seconds. `--wait` returns once every service is healthy and the made-up calendars have been added and read once.

| Open | What |
|---|---|
| http://127.0.0.1:3000/docs | The API, with its interactive documentation. Choose **Authorize** and paste the token from `docker compose run --rm demo token` |
| http://127.0.0.1:9090 | Prometheus. **Status → Targets** shows the API and both workers; **Alerts** shows the rules |
| http://127.0.0.1:3001 | Grafana, if started with `--profile grafana`: the Rental Sync dashboard, read-only |

```bash
docker compose --profile grafana up --wait    # add Grafana
docker compose run --rm demo                  # list the scenarios
docker compose run --rm demo outage           # run one
docker compose logs -f worker                 # watch the workers' JSON logs
docker compose down                           # stop, keeping the data
docker compose down -v                        # stop and forget everything, secrets included
```

Every port is published on `127.0.0.1` only, so nothing in the lab can be reached from another machine.

## Try the scenarios

The made-up booking site has two properties, each listed on two sites, as a host would have them:

| Property | Calendars |
|---|---|
| `beach-house` | `airbnb`, `vrbo` (whose events name the guest, as Vrbo's do: made-up names, never shown or logged) |
| `city-loft` | `airbnb`, `booking` |

Each scenario changes the booking site, asks the service to read every calendar now, waits for the workers, and prints what the API reports:

```bash
docker compose run --rm demo <scenario>
```

| Scenario | What happens on the site | What the service does |
|---|---|---|
| `new-booking` | A guest books the beach house on Airbnb | The nights close after the next read |
| `cancellation` | A guest cancels on Vrbo | The nights **stay closed**, and a release waits for a person. `demo approve` is that person: after it, the nights open |
| `double-booking` | Vrbo sells nights that Airbnb already sold | Both keep the nights, and the property shows a conflict |
| `outage` | Booking.com's calendar answers 503 | The read fails, every night stays held, and the calendar is no longer current. Left long enough, it turns stale and an alert fires |
| `cut-short` | Airbnb's calendar arrives cut off in the middle | The half-file is not trusted: nothing it seems to drop is released |
| `recover` | Every calendar answers again | Everything is current again |
| `reset` | The site goes back to how it started | Bookings that vanish wait as releases, as any vanished booking would |

`demo show` prints the state without changing anything, and `demo approve` approves every waiting release, except one where a whole calendar vanished at once, which a person should look at first.

**What to notice:** no failure ever opens a night. An outage, a half calendar and a cancellation all leave the nights closed. Only a complete, current read of the same calendar, after a person approves, opens one. That is the library's central rule, shown here end to end.

### Both directions

```bash
docker compose run --rm demo two-way
```

The service publishes a calendar for each listing (the nights its property's *other* listings hold, dates only), and the made-up site imports it, the way a real site imports a link. The secret link goes from the API's answer to the site without being printed. The site refreshes every minute, keeps its last import when a download fails, and refuses a booking for an imported night: the command ends by trying to book Vrbo for nights sold on Airbnb, and shows it refused. Run it again after any scenario: a cancellation leaves Vrbo's calendar only after `demo approve`.

The site re-exports nothing it imports; loops through sites that do are tested in process, in `test/two-way.test.ts`.

## Faults and load

Beyond the scenarios, the booking site can break any calendar in each of the ways in [src/lab/faults.ts](src/lab/faults.ts): `status-503`, `status-500`, `status-429`, `status-404`, `slow`, `too-slow`, `drip`, `hang`, `sign-in`, `half`, `reset`, `empty-calendar`, `empty-body`, `garbage`, `duplicates`, `stale`, `redirect` and `huge`. It also serves generated calendars, `gen-1` to `gen-20000`, five made-up stays each, for load runs. The admin port is not published, so ask it from inside its container:

```bash
docker compose exec bookings node -e 'fetch("http://127.0.0.1:8080/faults/hang?listings=city-loft-airbnb",{method:"POST"}).then(r=>r.text()).then(console.log)'
docker compose exec bookings node -e 'fetch("http://127.0.0.1:8080/faults",{method:"DELETE"}).then(r=>r.text()).then(console.log)'
```

`listings=gen` applies a fault to every generated calendar. `npm run lab:bench` uses all of this to measure load and recovery; see [BENCHMARKS.md](BENCHMARKS.md).

## How it is put together

```
                         127.0.0.1 only
       :3000 ─────────────────┐   :9090 ───┐   :3001 ───┐
                              ▼            ▼            ▼
 ┌─ edge network ───────────────────────────────────────────────────┐
 │  seed, demo ──► api ◄── scrape ── prometheus ◄── grafana        │
 │                 │ ▲                  │                          │
 │                 │ └──── scrape ──── worker ×2 ──► bookings      │
 │                 │                     │      https://bookings.example
 └─────────────────┼─────────────────────┼─────────────────────────┘
 ┌─ data network (internal: no route out) ──────────────────────────┐
 │                 └──────► postgres ◄───┘   ◄── migrate (one-shot) │
 └──────────────────────────────────────────────────────────────────┘
   setup (one-shot, no network) writes every secret to the lab-state volume
```

| Service | Image | Runs | Health check |
|---|---|---|---|
| `setup` | lab | Once, first: makes the secrets and the booking site's certificate, keeps them on later runs | Exits 0 |
| `postgres` | `postgres:17-alpine` | Postgres, on the internal network only | `pg_isready` |
| `migrate` | service | Once per `up`: applies new migrations, or says "Already up to date." | Exits 0 |
| `api` | service | The REST API | `/readyz` on the operations port: the database answers with this release's migrations |
| `worker` ×2 | service | Reads due calendars and carries out requests | `/readyz` on the operations port: it reached the database lately |
| `bookings` | lab | The made-up booking site, `https://bookings.example` inside the lab | Its scenario port answers |
| `seed` | lab | Adds the four calendars through the API and reads them, then idles | Healthy once seeded |
| `prometheus` | `prom/prometheus` | Scrapes the API and every worker, evaluates the alert rules | `/-/ready` |
| `grafana` | `grafana/grafana` | Optional (`--profile grafana`): the dashboard | `/api/health` |
| `demo` | lab | On demand (`docker compose run`): the scenarios | |

Compose starts them in that order, each when what it needs is healthy or finished: setup, then Postgres, then migrations, then the API and workers, then the seed.

**Two images from one Dockerfile.** [Dockerfile](Dockerfile) builds the service in one stage with every dev tool, then copies only what runs into a clean `runtime` stage: the compiled JavaScript, production dependencies and migrations, owned by root and read-only to the process, which runs as `node`. npm and corepack are removed from it. The `lab` stage adds the booking site, setup and demo tools on top; the production image never holds them. `.dockerignore` lists the few files the build may see, so `private/`, `.env` files, `.git` and test fixtures never reach it. The lab test lists every file in the runtime image to check.

**Every image is pinned to a digest**, as the CI's actions are pinned to commits: a tag can be moved to a different image, a digest cannot.

## Secrets

The setup step makes every secret with Node's `crypto`, writes it once to the `lab-state` volume, and never prints one:

| Secret | Used by, as |
|---|---|
| Postgres password, and the `DATABASE_URL` built from it | Postgres as `POSTGRES_PASSWORD_FILE`; the API, workers and migrations as `DATABASE_URL_FILE` (migrations get nothing else) |
| Link encryption key | The API and workers, as `LINK_KEYS_FILE` |
| API token, and its SHA-256 hash | The token only for `seed` and `demo`; the hash for the API, as `API_TOKEN_HASHES_FILE` |
| Grafana admin password | Grafana, as `GF_SECURITY_ADMIN_PASSWORD__FILE` |
| A CA, and a certificate for `bookings.example` | The CA certificate for the workers; the certificate and key for the booking site |
| The lab's first day (not secret) | The booking site: its made-up bookings count from it |

Each secret goes to its user as a **file**, not an environment variable: `docker inspect` and crash reports show a container's environment, not its files. That is why the service now accepts `DATABASE_URL_FILE`, `LINK_KEYS_FILE` and `API_TOKEN_HASHES_FILE` beside the plain variables, as Docker, Kubernetes and most secret stores supply secrets. Setting both forms of one is an error.

Each container mounts **only its own folder** of the volume, read-only (Compose's volume `subpath`): the booking site cannot read the database password, and Postgres cannot read the API token.

Each file is written under a temporary name and renamed, so a setup stopped halfway never leaves a cut-off secret behind to be kept.

The CA's private key is never written down. Once it has signed the booking site's certificate, it is gone, so nothing can sign another certificate the workers would trust. Since it cannot sign a replacement either, both are made to last ten years. Setup makes new ones only if they cannot be read or name another host; then `docker compose restart bookings worker`, because those read them at start.

## How the workers reach a private address

The library refuses to download from private addresses, on purpose: a service that fetches any link it is given could otherwise be pointed at its own network (server-side request forgery). Inside Compose, the booking site is on exactly such an address, with a certificate from the lab's own CA.

Rather than weaken the library, the worker has a narrow way in, [src/feeds/lab.ts](src/feeds/lab.ts), off unless `LAB_CALENDAR_HOST` is set:

- one host name, matched exactly, over HTTPS on port 443 only;
- trusted through the lab's CA alone, never the system's, and `NODE_TLS_REJECT_UNAUTHORIZED=0` cannot switch that off;
- no redirects; otherwise the library's rules, copied from its downloader and tested side by side: the same size and time limits, the same failure codes and retries, `Retry-After` honoured.

While lab mode is on, every other link is refused with `host-not-allowed`, so a real calendar link added through `/docs` is never read. With lab mode off, which is everywhere but the lab, every link goes through the library's downloader, as always. The worker logs a warning at start when lab mode is on.

## Locked down

| | How |
|---|---|
| No root | Our containers run as `node`. Postgres's entrypoint starts as root to set up its data folder, then drops to `postgres`; it keeps only the five capabilities that needs |
| No privileges | Every container: `cap_drop: ALL` and `no-new-privileges` |
| Read-only file systems | Every container, with a small `/tmp` in memory where one is needed. The booking site binds port 443 as `node` through a per-container sysctl, not a capability |
| Networks | Postgres is only on the `data` network, which is `internal`: no route out, no published port. The rest share `edge` |
| Published ports | `127.0.0.1` only |
| Logs | JSON, rotated (10 MB × 3 per container). The lab test searches every container's logs for each secret, the feed links and the made-up guests' names |
| Grafana | Anonymous visitors may look, not change. No usage reporting or update checks |

## Tests

`npm run lab:test`, with the lab up, runs [test-lab/stack.test.ts](test-lab/stack.test.ts): 18 checks that need the real containers:

- every service is healthy, and the one-shot steps exited 0;
- our containers run as `node`, read-only, with no capabilities; ports are on `127.0.0.1`; Postgres is on the internal network alone;
- the runtime image holds no sources, tests, `.env`, `.git`, `.ics` files, lab tools or package manager;
- each scenario does what the table above says, through the public API;
- Prometheus scrapes the API and both workers, and loads all 8 alert rules (also checked with `promtool`); Grafana serves the dashboard read-only;
- no container's logs hold a secret, a feed link or a guest's name;
- a database restart is survived without restarting the API or workers; with one worker killed the other carries on, and `up` brings it back; a second `up` keeps the secrets and the data, and migrations have nothing to do.

The [Lab workflow](../.github/workflows/lab.yml) builds the images and runs these on every change to the service, on GitHub's free runners. The pieces the lab adds (secret files, the lab reader, the certificates, setup and the booking site) also have unit tests in [test/lab.test.ts](test/lab.test.ts), which run with the rest.

## When something goes wrong

| Symptom | Likely cause | What to do |
|---|---|---|
| `Bind for 127.0.0.1:3000 failed: port is already allocated` | Something else uses 3000, 9090 or 3001 | Stop it, or change the left side of `ports:` in `compose.yaml`, such as `"127.0.0.1:3100:3000"` |
| `Cannot connect to the Docker daemon` | Docker is not running | Start Docker Desktop and wait for it to say it is running |
| `docker compose up` sits for minutes with no output before building | Docker Desktop's credential helper is stuck (it can be, after sleep) | Quit and reopen Docker Desktop. The images are public: no login is needed |
| `invalid mount config … subpath` or `unknown field subpath` | Docker Engine before 26, or Compose before 2.23 | Update Docker Desktop |
| `dependency failed to start: container … is unhealthy` | One service did not become healthy | `docker compose ps -a` shows which; `docker compose logs <service>` says why. Every message names a setting or code, never a secret |
| `seed` unhealthy | The API or workers did not answer within two minutes, usually on a slow first start | `docker compose logs seed api worker`, then `docker compose up --wait` again: adding a calendar that exists is fine |
| `migrate` exited 1 | The database is from a newer release of the service (an older checkout against newer data) | `docker compose down -v` to start fresh: lab data is synthetic |
| The API answers 401 | The token is wrong, or the lab was reset with `down -v`, which makes a new one | `docker compose run --rm demo token` for the current one |
| A calendar shows `incomplete` or `stale` | An `outage` or `cut-short` scenario is still in effect | `docker compose run --rm demo recover` |
| `npm run lab:bench` stops at "Start the lab first" | The lab is not running, or not ready yet | `docker compose up --build --wait`, then run it again |
| `npm run lab:bench` times out waiting for workers | Fewer workers came up than asked, usually for lack of memory in Docker Desktop | Give Docker at least 4 GB, or run with fewer: the runner scales back to two at the end |
| After a benchmark, the API shows `load-…` calendars | The run stopped before its last step | `docker compose down -v && docker compose up --build --wait` for a clean lab |
| Nights stay closed after `reset` | Bookings that vanished wait as releases, as designed | `docker compose run --rm demo approve` |
| Grafana asks for a login | You opened an admin page; viewing needs none | The admin password: `docker compose exec grafana cat /run/secrets/grafana/admin-password` |
| The made-up bookings are all in the past | Their dates count from the day the lab was first started, so they do not move at midnight | `docker compose down -v`, then `up`: the new lab counts from today |
| Everything is odd after a Docker Desktop update | Old containers on new settings | `docker compose down`, then `docker compose up --build --wait` |

To start completely fresh: `docker compose --profile grafana --profile tools down -v --remove-orphans`, then `up` again.

## Trade-offs

| Choice | Instead of | Why, and what it costs |
|---|---|---|
| Secrets made by a setup container, in a volume | A `.env` file, or Compose `secrets:` from files on disk | One command and no file to write or leak. The cost: the secrets live only in that volume, so `down -v` replaces them, and the token must be read with `demo token` |
| Secrets as files (`_FILE`) | Environment variables | Not visible in `docker inspect` or a crash report. The service reads both, so a platform with only variables still works |
| A narrow lab reader in the worker | Turning the library's address checks off in the lab | The library's protection is never weakened, and production code cannot reach a private address unless `LAB_CALENDAR_HOST` names it. The cost: a second, small HTTPS client whose rules are copied from the library's and must be kept in step, tested beside it |
| Certificates made with Node's `crypto` | Installing OpenSSL in the image, or plain HTTP | The image needs no extra package, and the workers read HTTPS exactly as they would from Airbnb. The cost: about 100 lines that write X.509 by hand, checked by tests against Node's own TLS |
| `seed` stays up once done | A one-shot that exits | `docker compose up --wait` treats a finished one-shot as a failure unless something depends on it, so the seed marks itself healthy and idles (a few MB) |
| One Postgres role, the owner | A separate role for the application with fewer rights | Fewer moving parts in a lab. In production, migrations would run as the owner and the service as a role that cannot change the schema |
| Prometheus and its alert rules, no Alertmanager | A full alerting pipeline | The rules are real and tested; where alerts go (email, a pager) is a deployment choice |
| Compose | Kubernetes, or a local cluster | Compose is what a reader has, and it shows the same ideas: health checks, start order, replicas, networks, read-only containers. The image, probes, `_FILE` secrets and operations port are what a cluster would use too |

## From the lab to a real platform

The lab is not a deployment, but each part maps to one:

| In the lab | On a platform |
|---|---|
| The `runtime` image | The same image, built by CI and pushed to a registry |
| `migrate`, once per `up` | A release step or job that runs before the new version starts |
| `api`, `worker` ×2 | Two services from one image; workers scaled by queue depth (`rental_sync_queue_oldest_ready_seconds`) |
| `setup` and the `lab-state` volume | The platform's secret store, mounted as files |
| `postgres` | A managed Postgres 17: the service uses no extensions |
| Health checks | Liveness on `/healthz`, readiness on `/readyz`, on the operations port |
| `prometheus` and the alert rules | A managed Prometheus or the platform's metrics agent, with the same rules and an Alertmanager |
| `bookings` and lab mode | Nothing: `LAB_CALENDAR_HOST` stays unset, and only public calendars can be read |

[DEPLOYMENT.md](DEPLOYMENT.md) takes this further: two ways to deploy it, what each would cost, and what must be reviewed first. Nothing is deployed.
