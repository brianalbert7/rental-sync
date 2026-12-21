# Rental Sync service

A reference service around the Rental Sync library: the host that the library's [ARCHITECTURE.md](../ARCHITECTURE.md#fitting-it-into-an-application) describes, built once and generically, for **synthetic calendars only**.

> **Status: milestone 1 of 8.** It starts, answers `/healthz` and stops cleanly, and it has Postgres storage with migrations and encrypted calendar links. It has no API and reads no calendars yet. Do not give it real calendar links: it is built and tested for synthetic calendars only.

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

```bash
npm ci && npm run build        # the library, in the repository's root
cd service
npm ci --ignore-scripts
npm run build && npm start     # http://127.0.0.1:3000/healthz
```

| Variable | Default | |
|---|---|---|
| `HOST` | `127.0.0.1` | Where to listen. `0.0.0.0` only inside a container |
| `PORT` | `3000` | |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | How long a stop may take before the process exits with an error |
| `DATABASE_URL` | | `postgres://…`, for `migrate` and `reencrypt` so far. Never printed |
| `LINK_KEYS` | | Keys for calendar links: `1:<base64>,2:<base64>`, each 32 bytes from `openssl rand -base64 32`. New links use the highest version. Never printed |

A bad value stops the process at once with a message that names the variable, never its value.

| Command | Does |
|---|---|
| `npm run migrate` | Applies the migrations in `migrations/` that the database has not had, each in its own transaction. Run it once per release, before starting the new version |
| `npm run reencrypt` | After a new key is added to `LINK_KEYS`, encrypts every link with it. Then the old key can be removed |

## Tests

They run against a real Postgres. With Docker running, the tests start a throwaway Postgres 17 container themselves and remove it afterwards. Or set `TEST_DATABASE_URL` to a server you can throw away: the tests create and drop databases in it. `TEST_POSTGRES_IMAGE` picks another image.

`npm run verify` type-checks, builds and tests, including the built process itself. Linting runs from the root (`npm run lint`), with the library's settings, in the library's CI.

[LEARNING.md](LEARNING.md) explains the design, its costs, what can fail, and the ideas behind it.
