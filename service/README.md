# Rental Sync service

A reference service around the Rental Sync library: the host that the library's [ARCHITECTURE.md](../ARCHITECTURE.md#fitting-it-into-an-application) describes, built once and generically, for **synthetic calendars only**.

> **Status: milestone 3 of 8.** It has a REST API with token authentication and interactive documentation at `/docs`, workers that read calendars on a schedule and carry out requests from the API, Postgres storage with migrations, and encrypted calendar links. Do not give it real calendar links: it is built and tested for synthetic calendars only.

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
| `LINK_KEYS` | | Keys for calendar links: `1:<base64>,2:<base64>`, each 32 bytes from `openssl rand -base64 32`. New links use the highest version. Required. Never printed |
| `API_TOKEN_HASHES` | | SHA-256 hashes of the API tokens, in hex, separated by commas. Required. Several allow a token to be replaced without downtime |
| `WORKER_CONCURRENCY` | `4` | Calendars one worker process reads at once |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Logs are JSON lines on standard output |

A bad value stops the process at once with a message that names the variable, never its value.

| Command | Does |
|---|---|
| `npm run migrate` | Applies the migrations in `migrations/` that the database has not had, each in its own transaction. Run it once per release, before starting the new version |
| `npm run reencrypt` | After a new key is added to `LINK_KEYS`, encrypts every link with it. Then the old key can be removed |
| `npm run worker` | Reads calendars that are due, and carries out "sync now" and approvals. Several may run at once: they share the work through the database and never take the same job. Stops cleanly on SIGTERM |
| `npm run token` | Makes an API token. The token goes to the client; its hash goes into `API_TOKEN_HASHES` |
| `npm run openapi` | Writes [openapi.json](openapi.json) from the routes. A test fails if the committed file differs |

## The API

The routes, status codes, errors and examples are in [openapi.json](openapi.json), and at `/docs` on a running service. In short: sources under `/v1/properties/{property}/sources`, their blocks, releases, sync requests and history beneath each source, and availability and conflicts per property. Errors are problem documents (`application/problem+json`) with a stable `code`. Writes accept an `Idempotency-Key` header. Lists take `limit` and `cursor`. [LEARNING.md](LEARNING.md#4-milestone-2-the-rest-api) explains each choice.

Calendar links are write-only: no response, error or log line ever contains one. Block and release IDs are hashes, because the feed's own event IDs can name a guest.

## Tests

They run against a real Postgres. With Docker running, the tests start a throwaway Postgres 17 container themselves and remove it afterwards. Or set `TEST_DATABASE_URL` to a server you can throw away: the tests create and drop databases in it. `TEST_POSTGRES_IMAGE` picks another image.

`npm run verify` type-checks, builds and tests, including the built process itself, every route against a real database, and searches every response and log line for links, tokens and guest details. Linting runs from the root (`npm run lint`), with the library's settings, in the library's CI.

[LEARNING.md](LEARNING.md) explains the design, its costs, what can fail, and the ideas behind it.
