# Learning guide: the Rental Sync service

How the service is built and why, what it costs, what can go wrong, and the ideas an interviewer may ask about. It grows with each milestone. The library's own decisions are in [ARCHITECTURE.md](../ARCHITECTURE.md); this guide refers to them by number.

**Covered so far: milestone 0, the skeleton; milestone 1, Postgres storage; milestone 2, the REST API; milestone 3, workers and the job queue; milestone 4, observability; milestone 5, the Docker lab; milestone 6, failure testing and benchmarks; milestone 7, outbound calendars in both directions.**

## 1. The shape

```
             ┌──────────────── service/ ────────────────┐
 HTTP ─────► │ API process ──┐                          │
             │               ├──► Postgres              │
 timer ────► │ worker process┘                          │
             │        │ uses, through its npm package   │
             └────────┼─────────────────────────────────┘
                      ▼
               rental-sync library: read, plan, approve, write
               (pure decisions; storage and network passed in)
```

The library already makes every decision that could open a night by mistake, and it does so in pure functions (decision 1 of ARCHITECTURE.md). The service adds what a running system needs around them: storage, scheduling, an API, observability, packaging. It never interprets a calendar itself. If it ever needs to, that is a sign the code belongs in the library.

**Interview angle: functional core, imperative shell.** Decisions live in pure code that is easy to test thoroughly; the shell does input and output and stays thin. Here the "core" is a whole library, and the service is the shell.

## 2. Decisions so far

### Separate folder, same repository, used through the package

The service depends on `"rental-sync": "file:.."`. npm links the library's folder, and imports resolve through the library's `exports` to its built `dist/`. So the service can only use what the library exports, exactly as an outside host could.

*Cost:* the library must be built before the service. CI does it in that order.

*Alternative:* importing `../src/*.ts` directly. Faster to start, but it would let the service reach into internals and hide gaps in the public API.

### Settings from the environment, checked at start

`loadConfig` reads `HOST`, `PORT` and `SHUTDOWN_TIMEOUT_MS`, and stops the process on a bad one. Numbers must be digits only, because JavaScript's `Number` reads `""` as 0, `"1e3"` as 1000 and `" 8 "` as 8. Errors name the variable but never repeat its value, because later settings are secrets.

**Interview angle: the twelve-factor app.** Config in the environment, not in files baked into the image, so the same image runs anywhere. *Fail fast*: a wrong setting found at start is cheaper than one found at 3 a.m. under load.

### Listening on `127.0.0.1` by default

The API will hold calendar links, which are credentials. A default of `0.0.0.0` would expose it to the whole network the first time someone runs it on a laptop in a café. Inside a container it must be `0.0.0.0` to be reachable at all, which the container's settings will say explicitly.

**Interview angle: secure by default.** The safe choice needs no action; the risky one needs a deliberate one.

### Liveness is not readiness

`/healthz` says only "the process answers". It checks nothing else on purpose: if it checked the database, a slow database would make the platform restart every process at once, which makes things worse. Milestone 4 adds `/readyz`, which does check dependencies and only takes a process out of the load balancer.

### Stopping cleanly

On SIGTERM the server stops accepting connections, lets running requests finish, and exits 0. If that takes longer than `SHUTDOWN_TIMEOUT_MS`, it exits 1, because the platform will kill it soon anyway and a clear code helps more than a hang. A second SIGTERM during the stop is ignored, since some process wrappers send two.

The entry point (`main.ts`) is a file of its own, so importing the server in a test never starts one. It also catches errors that nothing else caught: Node's own report of those prints the message and stack, and a message may one day contain a calendar link. Only a code such as `EADDRINUSE` is printed.

**Found by a test:** a request that is still running when the stop begins keeps its connection open after it is answered, for the keep-alive time of 72 seconds, and the server waits for it. So every answer sent during a stop says `Connection: close`. The test fails without that line.

**Interview angle: graceful shutdown.** Platforms send SIGTERM, wait a grace period, then SIGKILL. Deploys, scaling down and moving hosts all do this, many times a day. A service that drops requests on SIGTERM drops them on every deploy.

## 3. Milestone 1: Postgres storage

### The tables

| Table | Holds | Written by |
|---|---|---|
| `sync_sources` | One row per source ID: its revision, and the library's `SourceState` as JSON | `PostgresStore` |
| `blocks` | The library's `ExternalBlock`s, one row per source and key | `PostgresStore.commit` |
| `attempts` | Every `Attempt`, newest found by an index on `(source_id, id desc)` | `PostgresStore.record` |
| `sources` | The calendars to read: ID, time zone, encrypted link, key version | `addSource`, `reencryptLinks` |
| `schema_migrations` | Which migrations ran, with each file's SHA-256 | `migrate` |

`sync_sources` and `sources` are separate on purpose. The library's store accepts any source ID, as its shared tests expect, and knows nothing about links or time zones. `sources` is the service's own list.

Ranges are stored as JSON, as the library gives them. Postgres has a `datemultirange` type that would allow overlap queries in SQL, but it joins ranges that touch, while the library keeps `[10th, 12th)` and `[12th, 15th)` apart. Storing them changed would make `load` return something other than what was committed. If SQL ever needs to find overlaps, a column can be derived from the JSON then.

### Migrations under version control

Numbered files in `migrations/`, applied in order by `npm run migrate`:

- **Each in its own transaction.** Postgres can roll back schema changes (`create table`, `alter table`), so a migration that fails halfway leaves nothing behind. A test makes one fail on purpose and checks.
- **Recorded with a checksum.** If a migration that a database has already run was edited since, the database is refused. Otherwise two databases could claim the same version with different tables.
- **Locked by a committed list.** `migrations.lock` holds each file's SHA-256, and a test fails if a file changes. So an edit shows in review, before any database sees it.
- **Newer databases are refused.** A database with a migration this release does not know belongs to a newer release. Guessing could lose blocks, and a lost block opens a night. This is the library's decision 21, for Postgres.
- **One runner at a time.** `pg_advisory_lock` makes a second `migrate` wait for the first. A test runs three at once. The runner turns off the 30-second query limit on its own connection, because waiting for another runner, or building an index, can take longer; a test holds the lock for longer than the limit. Found by the independent review.
- **Not run by the API at start.** Several copies starting together would race, and a slow migration would hold up every start. It is its own step of a release, and `PostgresStore.open` only checks that the database is current.

**Interview angle:** "expand and contract" migrations. A change that removes or renames something is done in steps: add the new column, write both, move readers, then remove the old one, so old and new code can run side by side during a deploy. Not needed yet, but it is why migrations are append-only.

### Concurrency in the store

Three places where two things can happen at once, each with a test that fails if the protection is removed (each was checked by removing it):

1. **Two syncs of one source commit from the same revision.** `commit` runs `update sync_sources set revision = revision + 1 where source_id = $1 and revision = $2`. The second waits for the first's row lock, then Postgres checks the `where` again against the new row, finds the revision changed, and updates nothing: it returns false. Checking first and writing afterwards (*check-then-act*) lets both win, and the test shows it 100 times out of 100.
2. **A load while a commit is under way.** `load` reads the revision and the blocks in one `repeatable read` transaction, so both come from the same moment. With two ordinary statements, a commit between them pairs the old revision with newer blocks. The test makes that happen on purpose: it slips a commit in between the two queries, and checks that `load` still returns one consistent moment.
3. **Two attempts recorded at once.** The next state depends on the last one (`consecutiveFailures + 1`). Without `select … for update`, two records read the same count and one increment is lost (*lost update*). The test records 40 failures over four pools and expects 40.

No lock is held while a calendar is read, only during the short commit. That is *optimistic concurrency*: assume no conflict, detect it at the end, and let the loser retry. It suits work where conflicts are rare and the slow part (the download) happens outside the database.

**Interview angle: isolation levels.** Read committed (the default) gives each *statement* a fresh view, which is why the two-statement `load` could mix commits. Repeatable read gives the whole *transaction* one view. Serializable adds checks that the result equals some order of transactions one after another, at the cost of retries. Choose per transaction, not per database.

### Encrypted calendar links

A link is a credential: whoever has it can read the bookings. So:

- **AES-256-GCM**, authenticated encryption: it hides the link and detects any change to the stored bytes. A test flips each byte in turn.
- **A random 12-byte IV per encryption.** The same link stored twice gives different bytes, so equal links cannot be spotted in the table. Reusing an IV with GCM would leak the key stream, so it is never chosen by hand.
- **The source ID as associated data.** It is not encrypted but is part of the check, so a value copied to another row fails to decrypt there. Without it, someone who could write to the table could make source B read source A's calendar.
- **Key versions.** Each row says which key encrypted it. To change keys: add the new one to `LINK_KEYS` (the highest version is used for new links), run `npm run reencrypt`, then remove the old one. Re-encryption takes one row at a time with `for update skip locked`, so two runs share the work and stopping halfway is safe.
- **One error for every failure.** Wrong key, changed bytes or wrong row all say "could not be decrypted", with no cause attached.

Links are checked before they are stored, with the library's `normalizeFeedUrl` (https only, a host name, no password, no other port) and a list of names that are private by convention (`localhost`, `.internal`, `.local`, single words, also with a trailing dot). That only catches mistakes early. The real SSRF defence stays in the download: the address is checked inside the DNS lookup of every connection (decision 9), because a public name can point to a private address later.

**What encryption here does not protect against:** someone who has both the database and `LINK_KEYS`, which is anyone who can run the service. Keys belong in a platform's secret store, separate from database backups.

**Interview angle: envelope encryption.** In a cloud, `LINK_KEYS` would itself be encrypted by a key management service (KMS), and only decrypted in memory at start. Rotating the outer key then needs no re-encryption of rows.

### Tests against a real Postgres

The tests start a throwaway Postgres 17 container (or use `TEST_DATABASE_URL`, as CI does with a service container), and each test gets a new, empty database. Mocks would have passed every concurrency test above, because the behaviour under test is Postgres's own locking.

The library's store tests are shared: the cases that its in-memory and SQLite stores pass now run, unchanged, against Postgres too. That is a *contract test*: one set of expectations, many implementations.

A further test reads every column of every table, bytes included, and searches for the link, its host and path, and the key. It finds nothing.

## 4. Milestone 2: the REST API

### The routes

| Route | Does |
|---|---|
| `GET /v1/sources` | Lists sources, filtered by property or enabled, a page at a time |
| `POST /v1/properties/{p}/sources` | Adds a source. Its link is checked, encrypted, and never returned |
| `GET`, `PATCH`, `DELETE /v1/properties/{p}/sources/{name}` | One source with its freshness; change it; remove it |
| `GET …/{name}/blocks` | The nights the source holds |
| `GET …/{name}/releases` | Nights it no longer claims, waiting for a person |
| `POST …/{name}/releases/{id}/approvals` | Approves one release of exact nights (202) |
| `POST`, `GET …/{name}/sync-requests`, `GET /v1/sync-requests/{id}` | Asks for a read now (202); lists and shows requests |
| `GET …/{name}/attempts` | Sync history, newest first |
| `GET /v1/properties/{p}/availability?from&to` | Every source's nights together, and how far to trust them |
| `GET /v1/properties/{p}/conflicts` | Nights held by two calendars at once |
| `GET /healthz`, `/readyz`, `/docs`, `/openapi.json` | Probes and documentation. No token |

Sources live under their property because the property is what every question is about: "is the beach house free?" A source's ID is `property/name`, and a database check keeps the two in step.

**Writes that read a calendar return 202, not 200.** The API never reads a calendar itself: that can take 30 seconds and must not run twice at once, so it is the worker's job (milestone 3). The API records a request and answers at once, with a `Location` to follow. Asking twice while one waits returns the same request, enforced by a partial unique index (`where status = 'queued'`), so a click-happy client cannot queue ten reads.

**Approving a release does not open anything.** It queues a request that the worker will carry out by reading the calendar again and opening the nights only if the release is still exactly the same (decision 20). A release's ID is a hash of everything about it, so if the nights changed since the person looked, the ID no longer matches and nothing opens.

### IDs that reveal nothing

The library keys a block by the feed's event ID, and its release IDs contain that key. Event IDs can hold a guest's name or email address. The API shows hashes instead (`blk_…`, `rel_…`): stable, so a client can refer to them, but they reveal nothing. Tests sync a calendar whose event ID and summary name a guest, then search every response for the name.

### Tokens

A token is 32 random bytes, `rsk_` and base64url, made by `npm run token` and shown once. The service keeps only SHA-256 hashes, in `API_TOKEN_HASHES`, so a leaked setting or database dump gives no one access. A plain hash is enough because the token is random, not chosen by a person: there is nothing to guess. Passwords need slow, salted hashes because people pick guessable ones.

Every stored hash is compared with `timingSafeEqual`, and all of them every time, so the time taken does not reveal which token or how many bytes matched. Several hashes may be listed: add the new token's hash, move the clients, remove the old one, and nothing breaks in between.

### Validation

Every route has a JSON Schema (written with TypeBox), and Fastify checks each request against it before the handler runs. Unknown fields are refused, not dropped: a typo like `enabeld: false` should fail, not quietly change nothing. All problems come back at once.

The same schemas shape the responses: Fastify writes them through `fast-json-stringify`, which leaves out any field not in the schema. So a handler that one day returned a row with its encrypted link would still not send it. The OpenAPI document is generated from these schemas too, so the documentation cannot drift from what is checked.

Query strings arrive as text, so `limit=50` must become the number 50. A JSON body has real types, and converting them would accept wrong requests: `{"enabled": null}` would become `false` and quietly disable a source. So bodies have their own validator that converts nothing.

Some rules do not fit a schema: a real date (`2027-02-30` matches the pattern), a real time zone, a public link. The handlers check those and answer with their own `code`.

### Errors

Every error is a *problem document* (RFC 9457), served as `application/problem+json`:

```json
{ "type": "about:blank", "status": 409, "code": "source-enabled",
  "title": "Disable the source before removing it." }
```

`code` is stable, for programs; `title` is for people. Nothing from the request is ever repeated, not even the name of an unknown field, only where it was: Fastify's own JSON parser message quotes the broken body, and a body may hold a link, so each of Fastify's errors is mapped to fixed words. A 500 says only "Something went wrong."; the log gets the error's class and code, never its message.

| Status | When |
|---|---|
| 200, 201, 204 | Read, created (with `Location`), removed |
| 202 | Accepted: the worker will do it |
| 400 | The request is wrong. `errors` lists each field and rule |
| 401 | No valid token, with `WWW-Authenticate: Bearer` |
| 404 | No such source, request, release or route |
| 409 | It conflicts with the current state: the name exists, the source is disabled or still holds nights |
| 413, 415 | Too large (16 KB), or not JSON |
| 422 | An idempotency key reused for a different request |
| 503 | `/readyz`: the database is not answering or not migrated |

### Idempotency keys

A client that times out does not know whether its request arrived. Retrying could create a second source; not retrying could lose the first. With an `Idempotency-Key` header, a retry gets the first answer back and changes nothing.

The work and the stored answer are **one transaction**. It starts by inserting the key; a second request with the same key waits on that row until the first commits, then replays its answer. If the work fails, the transaction rolls back, the key goes with it, and the client can fix the request and retry with the same key. The same key with a different body is refused with 422: that is a bug in the client, and replaying would hand it the wrong answer. Keys belong to the token that used them and are forgotten after 24 hours. The request body is never stored, only a fingerprint of it, because it may hold a link. The fingerprint is an HMAC with a key derived from the link key, not a plain hash: with a plain hash, anyone who could read the table could confirm a guessed link. The body is put in a canonical form first, so the same fields in another order are the same request. (A new link key changes the fingerprints, so a retry across that moment gets a 422: rare, and safe.)

Expired keys are cleaned up a few at a time by the writes themselves, skipping rows another request has locked (`for update skip locked`). Without the skip, two requests cleaning up at once could each wait for the other: a deadlock that Postgres resolves by failing one of them.

A test sends the same request 12 times at once with one key: one source is created, one answer is "fresh", eleven are replays.

**A deadlock found by that test.** The first version looked up the source through the pool while the transaction held a connection. With 12 requests and 10 connections, every connection was held by a transaction waiting for a second one: nothing could move. The rule now: inside a transaction, use only its connection.

### Pagination and filtering

Lists use *keyset* pagination: the cursor is the last item's sort key (an ID, or a time and ID), and the next page is `where key > cursor`. Unlike `offset`, a row added before the cursor does not shift the next page, and a deep page costs the same as the first. Cursors are opaque to clients (base64 JSON), checked when they come back, and refused with 400 if they are not ours.

**A bug the review found.** Postgres keeps times to the microsecond; a JavaScript `Date` to the millisecond. The first cursor for sync requests held the time as JavaScript saw it, so every row a fraction of a millisecond older than the last one shown was skipped. The cursor now holds the time exactly as Postgres wrote it, and a test makes five requests within one millisecond, then pages through them one at a time.

### Removing a source

A source can be removed only when it is disabled and holds no nights, because removing it must never open a night. Its state and history go with it, in the same transaction: otherwise a new source of the same name would inherit the old calendar's freshness, and availability would call a never-read calendar current. The review found that one too.

### Logs

The service logs JSON lines (pino, Fastify's logger), one per request: method, the route's *pattern* (`/v1/properties/:propertyId/sources`), status, time and a request ID. Never the URL, which holds property and source names, never headers, which hold the token, and never bodies, which hold links. Fastify's own request logs are off, because they print the URL. A test captures the log and searches it for the link, the token, the idempotency key and the property name.

### Availability: free is a claim, not a fact

`unavailable` lists the nights any source holds, waiting releases included, because a night waiting for release is still closed. Nights not listed are free only as far as these calendars know: a source may be stale, partly unreadable or never read. So every answer carries each source's freshness and `allCurrent`. A source is *stale* after three missed reads, and never sooner than 6 hours, because sites only refresh their feeds every few hours. The API never promises that a night is free, only what the calendars said and how recently.

## 5. Milestone 3: workers and the job queue

### One queue, in Postgres

```
 API: "sync now", "approve" ──► sync_requests ◄── schedule: sources that are due
                                     │  claim: for update skip locked, lease
                     ┌───────────────┼───────────────┐
                  worker          worker          worker      (any number, any machine)
                     │ library: read, plan, save, record — each write checks the lease
                     ▼
                 blocks, attempts, sync_sources
```

The jobs are the `sync_requests` rows the API already wrote. Workers take them with `select … for update skip locked`: each worker locks the row it takes and skips rows others have locked, so two workers never take one job and never wait for each other. There is no Redis, no Kafka and no separate scheduler. A few thousand calendars, each read every hour or so, is a handful of rows a minute, and keeping the jobs in the same database as their results means a job and its outcome can be saved in one transaction.

**Interview angle: when is a database a good enough queue?** When the volume is modest, the jobs must commit with the data they change, and you would rather run one system than two. It stops being enough at many thousands of jobs a second, or when jobs need fan-out to many consumers.

### The schedule

No cron is needed. Every worker, each time it looks for work, queues a sync for each enabled source that is due. "Due" is the library's own rule: the source's `nextAttemptAt`, which the library sets after every attempt. A unique index on waiting syncs means two workers doing this at once queue each source once. A source whose sync failed for good waits its normal interval before the schedule tries it again, so a broken source is not retried in a tight loop. A shorter interval takes effect after the next read, which is when the library sets the next time.

A worker looks for work every 2 seconds when idle, and at once when it finishes a job. Postgres `LISTEN/NOTIFY` could wake it sooner; polling is simpler, and 2 seconds is nothing next to calendars that change every few hours.

### Leases and fencing tokens

A worker that takes a job gets a **lease**: a random token, and a time it runs out (60 seconds), which the worker renews every 20 seconds while it works. If the worker dies, the renewals stop, the lease runs out, and any worker takes the job back.

That alone is not enough. A worker can also *stall*: a long garbage collection, a laptop lid, a network partition. Its lease runs out and another worker takes the job, and then the first one wakes up, unaware, holding an old copy of the calendar. So every write a worker makes, saving blocks and recording the attempt, starts by locking the job row and checking that the lease token is still its own, in the same transaction as the write. The token is a **fencing token**: a stalled worker's writes are refused, however late they arrive. A test makes exactly this happen: the stalled worker wakes first with an old copy, and the test checks that its save is refused and the newer read wins. Removing the check makes that test fail.

The library's revision check (`commit … where revision = $loaded`) catches the other order: if the newer worker saves first, the stalled one's revision is out of date.

### One source at a time, and isolation

A partial unique index allows one running job per source. So two workers never read the same calendar at once, and a scheduled sync never races an approval of the same source.

The unit of work, and of failure, is **one source**. A job reads one calendar and writes only that source's blocks and history. A calendar that hangs holds one slot of one worker, and that read is cancelled when the lease is lost or the worker stops. An exception in one job, even a bug, ends that job alone. Properties share nothing at all: they meet only when availability is read. A test runs a hanging source, a failing one and a broken one next to healthy sources of two properties, and the healthy ones finish.

### Two kinds of failure, two kinds of retry

| Failure | Example | What happens |
|---|---|---|
| **The calendar's** | Timeout, an HTTP 503, an error page, a cut-off file | A normal result: recorded as an attempt, the job is done. The library's backoff sets the next attempt: about a minute, then twice as long each time, with jitter, up to the source's interval |
| **The service's** | The database dropped the connection, a bug, the worker died | The job is tried again: 5 s, 10 s, 20 s… up to 15 minutes, with jitter between half and all of each wait, 5 tries in all, then `failed`. Each failed try is kept in `failures`, as a code |

Keeping them apart matters. A calendar that is down is not a broken job, and retrying it as one would hammer a site that asked us to wait. A broken job is not news about the calendar, and must not make it look stale or fresh.

**Jitter** spreads retries out. Without it, a hundred jobs that failed together, because the database restarted say, all come back at the same moment and fail together again.

A link that cannot be decrypted fails at once: no retry will fix a missing key.

### Approving a release, safely

An approval job reads the calendar again, as a sync does, and passes the library one predicate: approve this release only if it is the one the person saw. The ID they approved is a hash of the stored release: the block, the reason, the nights and since when they wait. The release the planner proposes now may be smaller, because nights pass, day by day. So the worker compares the proposal with the release stored when the job began: same ID, same reason, same start, same warning, and no night that was not in it. If the guest came back or the dates moved, nothing matches and nothing opens. The library itself refuses every release when the calendar was not read completely.

The job's outcome says `released: true` or `false`. The `true` is written in the same transaction that opens the nights, so a job that fails afterwards, and is tried again with nothing left to approve, still reports what it did.

**A bug the tests found.** Postgres stores JSON objects with their keys in its own order, `end` before `start`. The API hashed ranges read back from the database; the worker hashed the planner's fresh ones. So the same release had two IDs, and approvals never matched. Ranges are now hashed as `[start, end]` pairs. (So an approval queued with an ID from milestone 2 reports `released: false`: read the release again for its new ID.)

**A bug the review found.** The worker first compared the proposal's own hash with the approved ID. Once the first night of a release had passed, the proposal no longer had it, its hash differed, and the release could never be approved. It failed safe, opening nothing, but it failed. A test now approves on the third night of a cancelled stay.

### Why no failure can open a night

| What fails | Why nothing opens |
|---|---|
| The network, the site, the file | The library treats any read it cannot fully trust as "release nothing" |
| The database, during a save | The save is one transaction: it rolls back whole. The job is retried, and checks the calendar again |
| The worker dies | Nothing after its last commit happened. The job is taken again and starts from the calendar |
| A worker stalls and wakes up late | Its lease token no longer matches: every write is refused |
| The source is removed during a sync | The save locks the source `for share`, and the source must hold no nights to be removed; the job goes with it. Both lock the source before the job, so they cannot deadlock |
| An approval for nights that changed | It no longer matches any proposal |
| A worker loses its approval job, then wakes with a calendar that would open it | Its save is refused: the lease is no longer its own |

Each row is a test, and the crash rows also run against the built worker process, stopped with `kill -9`.

### Stopping a worker

On SIGTERM a worker stops taking jobs and waits for those running. Any still running after `SHUTDOWN_TIMEOUT_MS` are cancelled and **given back untouched**: back to `queued`, the try not counted, nothing recorded. If a newer request of the same kind is already waiting, the job is marked `done` with `replaced: true`, since the newer one will do its work. (A newer request that arrives in the very moment the job is given back trips the unique index on waiting jobs; the worker then looks again, and hands over.) The limit counts from the signal, housekeeping included; after it, a worker waits two more seconds at most for cancelled jobs to give their work back.

## 6. Milestone 4: observability

Observability answers three questions about a running system without a debugger: **is it working** (probes), **how well** (metrics), and **what happened to this one thing** (logs). The [README](README.md#operations) lists every probe, log field, metric and alert. This chapter is about why they look as they do.

### Structured logs, and why they are safe

Every line is one JSON object with the same base fields in both processes (`service`, `component`, `version`, `time`, `level`, `event`), written by pino. JSON because log platforms filter on fields: `event="sync-attempt" and result!="complete"` is a query, while a sentence is a regular expression. pino because it is what Fastify already uses, and it is fast: it writes one string and does no formatting in the process.

The important decision is **what may go into a line**. The service handles calendar links, which are credentials, and calendars, which name guests. So lines are built field by field from things that are safe by construction: source IDs, job IDs, codes, counts and durations. The `sync-attempt` line is built from the library's `Attempt`, which holds nothing else. Errors are logged by class and code only: an error's message is not known to be safe, because a network error names the URL it failed on, and the URL is the secret.

pino's redaction list (`link`, `url`, `token`, `summary`, `uid`, `headers` and more) is a **second guard**: it replaces those fields if a future change ever logs one. It is not the reason the logs are safe, because it only catches fields by name: a link inside a message, or under a new name, would pass. Safety comes from what is written; tests check it. Every worker test and every API test ends by searching its logs for the links, tokens and guest name it planted.

**Interview angle: why not log everything and scrub it later?** Because scrubbing is pattern matching against secrets you cannot list in advance, and logs are copied to places you do not control within seconds. Writing only what is known to be safe is a rule a reviewer can check line by line.

### Following one request across processes

A client calls the API; minutes later a worker reads the calendar. To see both as one story, the request's ID travels with the job: the API stores it on the `sync_requests` row, and the worker puts it on every line about that job. A client may send its own `x-request-id`, which joins the service's lines to the client's own logs, but only if it is short and plain: a header is input, and an unchecked one would be a way to write anything, a link say, into the logs.

This is the core idea of distributed tracing, done with one column. Full tracing (OpenTelemetry, spans, a collector) would add timing for each step. It is worth it when a request crosses many services; here it crosses two, and the request ID answers the question that matters: what happened to this request.

### Liveness, readiness, and why they differ

| Probe | Question | If it fails, the platform... | So it must not check |
|---|---|---|---|
| Liveness `/healthz` | Is this process broken in a way only a restart fixes? | restarts it | the database: a restart does not fix a database, and restarting every copy at once makes an outage worse |
| Readiness `/readyz` | Can this process do useful work right now? | stops sending it traffic, and waits | anything another process is responsible for |

The API is ready when the database answers within 2 s with the right migrations, and stops being ready the moment it starts to shut down, so a platform moves traffic away while requests drain. A worker has no traffic to stop, but its readiness still says something: it reached the database in the last minute. Its liveness is more interesting: its loop records each round, and if a round has not started for a minute, the loop is stuck, which only a restart fixes. For that to mean "stuck" and not "the database is slow", the loop never waits on the database for more than 20 s: housekeeping that takes longer is left to finish on its own, and the loop goes round without it.

**A deliberate change from the plan.** The plan had the API's `/readyz` also check that a worker is alive. That would be wrong: with no workers, the API can still answer and queue requests, and taking it out of service would turn "calendars are not being read" into "nothing works". Workers being down is a condition to *alert* on (`rental_sync_workers_alive == 0`), not a reason to refuse traffic. Readiness is about this process only.

The test for readiness takes the database away for real: a TCP proxy between the pool and Postgres is cut, `/readyz` turns 503 within the 10 s the plan asked for (in practice within a few seconds), liveness stays 200, and when the proxy comes back `/readyz` is 200 again with no restart.

**A bug that test found.** Cutting the database while a transaction held a connection, between two of its queries, crashed the process. node-postgres reports a broken connection as an `error` event on the connection; while it sits in the pool the pool listens for that, but while checked out nothing did, and an `error` event with no listener is an uncaught exception. In production that would turn a brief database blip into every API and worker process exiting. Now every connection gets a listener when the pool creates it; the next query on it fails normally, and the pool discards it. A test cuts the connection in exactly that gap.

### Time limits the client enforces

Postgres's `statement_timeout` is enforced by the server. When the network stalls (packets dropped rather than refused) or no connection can be had, nothing answers at all, and a query can wait for minutes until TCP gives up. So everything that must answer quickly (readiness, the state gauges, `/v1/status`, a worker's housekeeping) also has a limit enforced in the process. A promise cannot be cancelled, so the stuck query is left to finish on its own; to keep it from holding one more connection at every scrape until the pool runs dry, a stuck reading is not started again until it ends (`bounded` in `observability/bounded.ts`).

**Found by the review.** The first version relied on `statement_timeout` alone, and the tests cut the database by resetting connections, which fails fast. The reviewer made a proxy that stops forwarding instead: `/metrics` hung, and with it every process metric, and `rental_sync_database_up` never turned 0, so the alert on it could not fire. The test now stalls the network that way.

### Metrics: counters per process, state from the database

Two kinds of number, collected two ways:

- **What a process did**: requests answered, attempts made, jobs claimed. Each process counts its own in memory, and Prometheus adds them up across processes. They are counters (only go up; Prometheus computes rates) and histograms (how long things took, in buckets, so percentiles can be computed across all processes).
- **What the state is**: sources by freshness, nights held, releases waiting, queue depth, live workers. No single process knows these, and with ten workers, ten processes would each know a tenth. So the API reads them from Postgres when Prometheus scrapes, in one read-only transaction with a 2 s limit. Every gauge in one scrape shares that one reading, so they agree with each other.

If the database does not answer, `rental_sync_database_up` is 0 and the state gauges are **absent**, not zero. "0 workers alive" and "I could not count the workers" are different facts, and an alert on the first should not fire on the second. (prom-client's own gauges always show a value, so these are small hand-written metric objects instead.)

The worker counts outcomes the way the logs name them: a calendar failure is an attempt `result="unavailable"` with its `failure` code, while the service's own failures are `rental_sync_jobs_ended_total{end="retry"|"failed"}`. The two-kinds-of-failure split from milestone 3 shows up again here, because they need different responses: one is a site's problem, the other is ours.

**Interview angle: cardinality.** Every distinct set of label values is a separate time series that Prometheus stores. A label holding a URL would make a new series for every URL ever requested: a scanner probing random paths would fill the server's memory. So routes are labelled by pattern, unknown URLs as `unmatched`, and nothing has a label more varied than a source ID. The tests request a URL with a link in it and check that the metrics hold neither the URL nor the link.

**Interview angle: pull or push?** Prometheus pulls: it scrapes each process. That needs each process reachable, but a process that has died simply stops answering, which is itself a signal. Push (StatsD, OpenTelemetry's push mode) suits short jobs that end before a scrape. These processes run for days, so pull is the simpler fit.

### A separate port for operations

Probes and metrics are served on `METRICS_PORT`, not the API's port, in both processes, with plain `node:http`: three fixed routes, no parameters, no body. The API port faces clients; the operations port faces the platform and Prometheus, inside the private network. Metrics name source IDs, which is fine inside but not something to publish, and a second port lets a network policy keep them apart without the API needing a second kind of credential. The worker, which serves no clients, gets probes and metrics the same way.

### What is not here, on purpose

- **Tracing with spans.** The request ID covers what two processes need. OpenTelemetry would be the next step with more services.
- **A log shipper or dashboards.** Logs go to standard output and metrics to a port: what to collect them with is the platform's choice (milestone 5 runs Prometheus locally in Docker Compose).
- **Alerts as configuration.** The README lists the rules in PromQL; loading them into Alertmanager is deployment, which is not done here.

## 7. Milestone 5: the Docker lab

[LAB.md](LAB.md) is the manual: how to start the lab, the scenarios, the services, and what to do when something goes wrong. This chapter is about the decisions behind it.

### One image, two targets, built in stages

The [Dockerfile](Dockerfile) has three stages. `build` installs everything, dev tools included, and compiles the library and the service. `runtime` starts again from the bare Node image and copies in only the compiled JavaScript, the production dependencies and the migrations. `lab` adds the made-up booking site and the demo tools on top of `runtime`.

A multi-stage build keeps the compiler, the tests and the dev dependencies out of what runs: less to download, and less for an attacker to use. The production image also loses npm and corepack, which a running service never needs. The files belong to root and the process runs as `node`, so a compromised process cannot rewrite its own code. Lock files are copied before the source, so changing code does not reinstall dependencies: Docker's layer cache does the rest.

`.dockerignore` is written as an allowlist (`*`, then `!` for the few files the build needs) rather than a list of things to leave out. A list of exclusions fails open: a new secret file nobody thought to list goes into the build. An allowlist fails closed. The lab test lists every file in the image to prove it.

**Interview angle: why pin images by digest?** `node:24-alpine` is a moving label: tomorrow it may be a different image, built from different packages. `@sha256:…` names exactly one image, forever, so a build is repeatable and a compromised tag cannot change what is shipped. Updating is then a deliberate change in a commit, which a reviewer sees.

### Start order, and health checks that mean something

Compose's `depends_on` can wait for three things: that a container started, that it is healthy, or that it finished successfully. The lab uses the last two: Postgres must be healthy before `migrate` runs; `migrate` must have exited 0 before the API and workers start; the API and workers must be healthy before the seed adds calendars. A health check that only asks "is the process there?" would let the API start against an unmigrated database. These checks ask the same question as the probes: is it ready to work?

Migrations run as their own one-shot service, on every `up`, never inside the API's start. Two API copies starting together would otherwise race to migrate (milestone 1). Running it every time is safe because `migrate` is idempotent: with nothing to apply, it says so and exits.

One snag: `docker compose up --wait` counts a one-shot container that has finished as a failure, unless another service depends on it. So the seed, once done, writes a marker, marks itself healthy and idles. It is a small cost (a few megabytes) for one command that returns only when the lab is truly ready.

### Secrets without a `.env` file

A lab that needs a hand-written `.env` file is a lab that fails for half its readers, and a `.env` file is the secret most often committed by mistake. So a `setup` container makes every secret on the first `up`: random bytes from Node's `crypto`, written once to a volume and kept on later runs. Kept matters: Postgres sets its password only when it first creates its data, so a new password on the second `up` would lock everything out.

Each secret reaches its user as a file (`DATABASE_URL_FILE` and so on), and each container mounts only its own folder of the volume, read-only. A container's environment shows up in `docker inspect`, in orchestration dashboards, and in some crash reports; a file does not. The service learned to read both forms, so a platform that only offers environment variables still works.

### Reaching a private address without weakening the library

The library refuses every private address, on purpose: it is the defence against server-side request forgery (ARCHITECTURE.md). Inside Compose, the booking site has a private address. The easy fix would be a switch that turns the check off. Then one mistaken setting in production would let any calendar link reach the database, the cloud's metadata service, or anything else on the network.

Instead the worker has a narrow second reader, on only when `LAB_CALENDAR_HOST` names a host. It reads that one host, on port 443, trusting only the lab's own CA, and follows no redirects. While it is on, every other link is refused, so the lab can read no real calendar even if someone adds one. With it off, every link goes through the library, whose code is unchanged. The decision is about blast radius: if the lab setting leaked into production, it would let the worker reach one named host, not the whole network.

The review found where a second HTTPS client drifts from the first. The library says `rejectUnauthorized: true` outright, so `NODE_TLS_REJECT_UNAUTHORIZED=0`, a common debugging switch, cannot turn certificate checks off; the first lab reader left it to the default. The library also retries a 408, honours `Retry-After`, refuses compressed bodies and checks a declared size before reading. The lab reader now copies each rule, with a test for each, side by side with the library's. Copying has a cost: the two must be kept in step. Exporting the library's internals would have changed its public API, which this project keeps stable.

The booking site is HTTPS, not plain HTTP, so the workers exercise the same TLS path as for Airbnb. The CA is made at setup with Node's `crypto`. Node can sign but cannot build a certificate, so about a hundred lines write the X.509 structure in DER by hand. The CA's private key is never saved: once it has signed the site's certificate it is thrown away, so nothing can sign another certificate the workers would trust. For the same reason it cannot sign a replacement, so both last ten years.

Hand-written encodings hide rare bugs. The review found one: DER writes an integer in the fewest bytes, so a serial number whose random first byte came out as zero, followed by a byte below 0x80, had one byte too many, and OpenSSL refused the certificate. That is about one certificate in 256, so one lab in 128 would have failed to start, and CI would have failed at random. The serial now always starts with a set bit, and a test makes 300 certificates. **Interview angle:** a test that passes once proves little about code that uses random input; run it many times, or control the randomness.

### Containers that cannot do much

Every container of ours runs as a non-root user, with a read-only file system, every Linux capability dropped, and `no-new-privileges`. Postgres needs a few capabilities at start, to set up its data folder as root before dropping to its own user: it keeps exactly those five. The booking site must listen on port 443, which normally needs root or the `NET_BIND_SERVICE` capability; a per-container sysctl lowers the privileged-port limit for that container's network only, so it needs neither.

Postgres sits alone on an `internal` network: no route out, and no published port. Everything published is bound to `127.0.0.1`, not `0.0.0.0`, so nothing in the lab can be reached from another machine on the same Wi-Fi.

**Interview angle: defence in depth.** No single setting here is the protection. If the API had a remote-code-execution bug, the attacker would find no root, no package manager, no writable code, no capabilities, and no route from the API to anything but Postgres and the booking site. Each layer limits what the failure of another costs.

### Testing the stack, not just the code

The unit and integration tests (milestones 1 to 4) prove the code against a real Postgres. They cannot prove that the image starts, that the health checks are right, that Prometheus finds the workers, or that the logs of every container are clean. [test-lab/stack.test.ts](test-lab/stack.test.ts) does, against the running containers, in CI on every change: it runs each scenario through the public API, restarts Postgres under the running service, kills a worker, and runs `up` a second time.

It found a real bug on its first day, one that had been in the API since milestone 2. The history route asked Postgres for `select id::text, … order by id desc`. In `ORDER BY`, a bare name refers first to the select list, so it sorted the IDs as *text*: "9" comes after "10". Until a source had ten attempts, text order and number order agree, and no test had ever recorded ten for one source. The lab records an attempt every few seconds, and within a minute the newest attempts went missing from the top of the list. The fix names the table's column (`order by attempts.id`), and a test now records twelve.

**Interview angle: why tests with small data miss bugs.** Many bugs only appear past a size or a boundary: a tenth row, a second page, a full disk, a year change. Unit tests tend to use the least data that shows a feature, which is exactly the data that hides boundary bugs. Running the real system for a while, with realistic volumes, finds what a careful test suite missed.

### Trade-offs

LAB.md has the full table. In short: a setup container instead of a `.env` file (one command, nothing to leak, but `down -v` replaces the secrets); secrets as files instead of variables; a narrow lab reader instead of weakening the library; hand-written certificates instead of OpenSSL in the image; one Postgres role, where production would separate the migration owner from the service; Prometheus and real alert rules, but no Alertmanager; and Compose, not Kubernetes, because it is what a reader has and it shows the same ideas.

## 8. Milestone 6: failure testing and benchmarks

The question an interviewer will ask about a sync service is not "how fast is it?" but "what happens when things break, and how do you know?". This milestone answers both, and in that order of importance.

### One rule, checked from the outside

Every failure test checks the same rule: **no blocked night opens unless a person approved its exact release.** The check does not trust the service's own account (a log line, a counter, an outcome saying `released: false`). It reads every stored night before the fault and after it, and compares the two sets ([test/support/ledger.ts](test/support/ledger.ts)). A night that was held and no longer is has opened, whatever the service says it did.

**Interview angle: test the invariant, not the implementation.** A test that checks "the code took the error branch" breaks when the code is refactored and passes when a new path opens nights. A test that checks the invariant on the stored data keeps working, and catches paths nobody thought of.

### Faults defined once

[src/lab/faults.ts](src/lab/faults.ts) lists the ways a calendar link goes wrong: error statuses (503 with `Retry-After`, 500, 429, 404), slow answers inside and past the time limit, a trickling body, a connection that never answers, a sign-in page, half a file, a reset connection, an empty calendar, an empty body, something that is not a calendar, duplicated events with a reused UID, an old cached copy, a redirect, and a file far too large. The same function serves them in two places:

- the **in-process suite** ([test/failures.test.ts](test/failures.test.ts)), on a local HTTPS server with the lab's certificates, read by the lab's real reader, in every CI run (about 35 s);
- the **Docker lab**, where the made-up booking site serves them on demand and `npm run lab:bench` drives them against real containers.

So the fast tests and the slow drills test the same faults, the same way. Each fault goes the whole way: TLS, HTTP, size and time limits, the library's reading, the planner, the database.

### What each kind of fault does

| Fault | The read | Nights | Why |
|---|---|---|---|
| Error status, timeout, reset, redirect, too large | `unavailable`, with its code | All kept | Nothing was read, so nothing is known |
| Sign-in page, empty body, garbage, half a file | `rejected` (or `incomplete`) | All kept | A file that is not a whole calendar proves nothing about what is missing |
| Empty calendar | `complete`, the whole feed vanished | Kept; releases wait | It may be real, or an incident at the site: a person decides |
| Old cached copy | `complete`, one booking missing | Kept; one release waits | Indistinguishable from a cancellation, so treated as one |
| Duplicated events, reused UID | `complete`, with issues | Kept, plus the extra nights the reused UID claims | Blocking too much is safe; afterwards those nights wait like any cancellation |
| Slow but within the limit | `complete` | Normal | Only latency changes |

The two "complete" faults are the interesting ones. The service *cannot* tell a stale copy from a real cancellation, so it must not try: it holds the nights and asks. That is the library's decisions 1 and 20 (only an approved release reopens a night; a release waits for a person) doing their job.

### Breaking the process, not just the input

- **Database cut in the middle of reads.** A TCP proxy ([test/support/proxy.ts](test/support/proxy.ts)) sits between the workers and Postgres, and the test cuts it: open connections drop, new ones are refused. The worker's commit fails, the transaction rolls back, the job is retried, and nothing is saved twice. Every attempt saved before the cut is still there afterwards, and no job stays claimed.
- **The real thing, in the lab.** `docker compose stop postgres` for 60 s during a run of 60 calendars: no attempt lost, no night opened, the API ready again half a second after Postgres started, and the first read finished about 2 s after that. The rest followed at the drill's own pace (each read takes 2 s on purpose). Jobs that were running when the database stopped had their 60 s leases run out during the outage, so they were taken back at once.
- **A worker killed.** `docker kill --signal KILL` in the middle of a run. Its jobs stay "running" until their lease runs out, then another worker takes them back: everything was read about 66 s after the kill. That number is the lease, on purpose: a shorter lease recovers faster but risks taking a job from a worker that is only slow. The fencing token makes that safe either way (a slow worker's late write is refused), so the lease is a dial between recovery time and wasted work, not between safety and speed.
- **Concurrency.** 60 calendars on 4 workers, each with its own connections, under ten mixed faults at once: the fake site counts requests per calendar in flight, and never sees more than one.

### Repeated requests

Clients retry; networks duplicate. Twenty identical "sync now" requests at once, with the same idempotency key or with twenty different keys, queue one job and read the calendar once. Twenty approvals of the same release at once open it once, count it once (`rental_sync_releases_opened_total 1`), and a late approval after it opened gets 404: there is nothing left to approve.

### Searching for a way to break the rule

Hand-written cases only test what someone thought of. The last test **searches**: 12 seeded random runs of 30 steps over three calendars of one property. Each step either changes a feed (any mix of six made-up stays), breaks it (a dropped connection, an empty body, a sign-in page, a cut file, an empty calendar), or sends an approval that is exact, stale (a release ID seen earlier), forged (random), or misdirected (another calendar's real release). After every step the ledger is checked: any night that opened must belong to the release that step approved exactly.

The generator is seeded (`mulberry32`), so a failure names its seed and step and can be repeated exactly. To check the test itself, the approval check was broken on purpose (`same = true`): the search found it on the second step of the first seed, where a stale approval opened five nights. The code was put back.

**Interview angle: property-based testing.** State the property, generate many inputs, check the property after each step, and make failures reproducible. It finds the cases you did not write. The cost is a test that is harder to read than an example, so it sits beside the examples, not instead of them.

### Benchmarks, and what they do not show

[BENCHMARKS.md](BENCHMARKS.md) has the numbers, the machine, and the commands to repeat them. In short:

- **The library** reads and plans a typical calendar (10 events) in about 0.06 ms, and a 10,000-event calendar (1.5 MB, near the size limit) in about 70 ms.
- **The lab** drains 5,000 calendars in about 29 s with one worker (two jobs at once) and about 11 s with four (eight at once). Each job takes about 4 to 6 ms; the rest is waiting in the queue, which is what a queue is for.
- **Recovery**: 1 to 2 s after a calendar fault ends; the first read about 2 s after a 60 s database outage ends; about 66 s after a worker is killed (the lease). Two runs gave nearly the same numbers.

What they do not show matters more. Booking sites refresh their exports every 30 minutes to 3 hours, so a calendar read every 30 minutes needs 0.6 reads a second per thousand calendars. The lab does hundreds a second, against a fake site on the same machine that answers in milliseconds. Real sites take hundreds of milliseconds, rate-limit, and fail, so real throughput is bounded by them and by politeness (back off on 429 and `Retry-After`), not by this code. And the numbers come from one laptop running everything, Postgres included, in Docker's VM: they compare configurations with each other; they do not predict a cloud bill.

**Interview angle: say what a benchmark does not show.** A number without its conditions misleads. Name the machine, the workload, the bottleneck, and the limit that matters in production.

### Trade-offs

- **Two suites, not one.** The in-process suite is fast and runs in every build; the lab drills are slow, need Docker, and run on demand (`npm run lab:bench`, or the hand-started Benchmarks workflow). The first catches regressions; the second proves the processes, the network and the real database behave as the first assumes.
- **Faults through the real reader, not mocks.** Slower than throwing an error from a fake, but it tests the TLS, size and time limits that a mock would skip.
- **A small timing helper instead of a benchmark library.** Vitest 5 made its benchmark API experimental; 40 lines of median and 95th percentile are easier to explain and do not move.
- **The lease is 60 s.** It sets worker-crash recovery at about a minute. Fine for calendars read every 30 to 60 minutes; a service with tighter deadlines would shorten it and renew more often.
- **The bench clean-up deletes its generated rows in SQL**, because the API refuses to remove a calendar that still holds nights. That refusal is the rule under test; bypassing it only for generated `load-` rows keeps the clean-up fast without weakening the API.

## 9. Milestone 7: outbound calendars, both directions

Until now the service only read. A host also has to *tell* each site which nights are gone, or a guest on Vrbo can book a night already sold on Airbnb. Every booking site does this the same way: it imports an iCalendar file from a link, every few hours. So the service now publishes one file per site, and the made-up sites import them.

```
 Airbnb ──export──► worker reads ──► Postgres ◄── API ──► /calendars/<secret>.ics ──► Vrbo imports
   ▲                                                                                  │
   └──── imports /calendars/<other secret>.ics ◄──── API ◄───── worker reads ◄─export─┘
```

### The routes

- `POST /v1/properties/{p}/calendars` with `{"destination": "vrbo"}` makes a calendar *for* Vrbo, and returns its secret path once. `null` is for a calendar app, or a site the service does not read.
- `GET` lists them (never with a secret), `POST …/{id}/link` replaces a secret, `DELETE …/{id}` stops one.
- `GET /calendars/{secret}.ics` serves it. It sits outside `/v1`, in its own Fastify scope, because a booking site cannot send an `Authorization` header: the secret in the path is the credential.

### What a calendar holds

The library already decided this, and the service only calls it ([src/outbound.ts](src/outbound.ts)):

- **Dates only.** `writeCalendar` writes `SUMMARY:Not available` and nothing else: no guest, no source, no reason. Nights that touch are one event, which also hides where one stay ends and the next begins (decision 15). The two-way test checks every line of every file against a short list of allowed properties, so a new field cannot slip in.
- **Never a site's own nights** (decision 16). If Airbnb's booking were sent back to Airbnb, Airbnb would block it with our copy; when the guest cancelled, our copy would keep the nights blocked there, and Airbnb's export would keep ours blocked here. So each calendar names its destination, and `outboundRanges` leaves that source out.
- **Waiting releases are still sent.** A night leaves every outbound calendar only when a person approves its release, the same rule as everywhere else. A cancellation on Airbnb reaches Vrbo after that approval, not before.
- **Stable event IDs.** Each ID is made from the dates and the calendar's public `calendarId`, so the same nights have the same ID in every download, on every day, without storing anything. Replacing the secret keeps the `calendarId`, so the site sees the same events under the new link. *Cost:* when a new stay touches an old one they merge, and the merged event has a new ID: the site sees one event replaced. The test shows exactly that, and that the other events keep their IDs.

### "I don't know" is an error, never an empty file

An empty calendar tells a site that every night is free. So the route answers **503 with `Retry-After`**, and no calendar at all, when:

- the database cannot be read within 5 s, or
- a source that belongs in the calendar has **never been read**, enabled or not: its nights are unknown, and the rest alone would say they are free. A property with no source at all is unknown too, and a calendar cannot be made for one.

Sites keep the last calendar they imported when a download fails, so a 503 leaves them as they were, which is the safe side. The simulated platform does the same, and the test cuts the database to check it. Once a source has been read, its blocks are kept through every later failure (the library never releases on a failure), so a source that is down *later* does not stop the calendar: it is sent with what that source last held.

*Cost:* a new source whose site is down holds up every other calendar of its property until its first read. That is deliberate: it is better to publish nothing new for a while than to publish "free" for nights nobody has checked. Disabling the source does not get round it (the independent review caught an early version where it did); removing a source that was never read does, because then the owner has said it is not part of the property.

### A secret in a URL

A secret in a path is weaker than one in a header: URLs are written to access logs, sent as `Referer`, kept in browser history and caches. So:

- **Stored as a SHA-256 hash.** The secret has 256 random bits, so the hash needs no salt and gives nothing away. A stolen database gives no one a feed.
- **Looked up by its hash**, with an index. The time a lookup takes depends on the hash, not on how much of a guess was right, so timing tells an attacker nothing.
- **Logged by route pattern.** The request log and the metrics use `/calendars/:file`, never the URL, as every route here already did. Every test ends by searching the logs for each secret, and the lab searches every container's logs for `rsc_`.
- **Shown once.** Only the answer that makes or replaces it holds the secret, with `Cache-Control: no-store`. Those two routes refuse an `Idempotency-Key`, because idempotency works by storing the answer, which would store the secret. A key that was silently ignored would let a client believe a retry is safe.
- **The same 404** for a wrong, stopped or replaced secret as for an address that does not exist: nothing to learn by guessing.
- **`rsc_` prefix**, like the API tokens' `rsk_`, so secret scanners can spot a leaked one, and the two are never mixed up.
- **Headers on the answer**: `no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`.

What it cannot fix: a proxy or load balancer in front of the service logs whole URLs by default. DEPLOYMENT.md says to turn that off for `/calendars/`.

### Loops: three layers

Two sites that each import the other through the service can keep a cancelled stay alive between them. Three things stop it, each for a different way a site behaves:

1. **The destination filter**, above: a site is never sent its own nights.
2. **Our own events, recognised.** Some sites put what they import into their own export under the *same* IDs. The worker passes every `calendarId` the property has ever published (stopped ones too) to the reader, which skips an event with our ID and the dates in that ID (decision 17). If the dates differ, someone changed it, and it counts as real.
3. **Copies under new IDs, marked.** Other sites re-export imports under IDs of their own. Nothing in the file says "copy", so the library works from timing (decision 18): a *new* block holding only nights we were already sending to that site is marked as a likely copy. It still blocks here and shows as a conflict, but is not published. This is on per source (`copiesImports`), only for sites known to do it, because a mark can be wrong.

A wrong mark hides a real booking from the other sites, so a mark must never outlive the reason for it. A mark is honoured only while its source is enabled and still has `copiesImports` on: turn either off and the booking is published at once. The worker always gives the library the nights it is sending (none, when the setting is off, the calendar is stopped, the site never downloaded it, or it is answering 503), so once the nights are no longer sent a mark expires after the grace period (6 hours) at the next read. The first version kept marks for ever once the setting was turned off; the independent review found it, and three tests now cover it. **Known limitation:** a person cannot yet say "this is a real booking" for one block through the API. The library has it (`verdict`); the service does not expose it. Today's ways out are waiting for the mark to expire, or turning `copiesImports` off for the whole source. [proposals/0001-real-booking-verdict.md](proposals/0001-real-booking-verdict.md) weighs the risk and proposes a narrow fix ("own" only, carried out by the worker like an approval), for review before any production use.

The two-way test runs layer 3 both ways. With `copiesImports` on, a cancelled Airbnb stay is free on Airbnb as soon as it is approved and Airbnb refreshes. With it off, Vrbo's copy is sent back to Airbnb, and the cancelled stay stays blocked there until a person also approves Vrbo's copy going away. With approvals in the way, a loop never runs forever here, but it costs a second approval and blocked nights for longer.

What is not solved (from decision 18): an owner who copies bookings by hand looks like a site that copies imports; two sites that import each other directly, without the service, loop by themselves; and a stay made and cancelled between two reads, while both sites are read at the same moment, can leave two unmarked copies. The service reads one source per job, but two sources of one property can be read by two workers at once. The result is the safe kind of wrong: nights stay blocked and show as a conflict.

### Delays, overlaps and duplicates

- **Delayed updates.** Every link has a delay: the site's export, our read, our publish, the other site's import. A guest can book the same nights on both sites inside that window. The service cannot prevent it, and does not promise to. It reports it: both bookings stay blocked everywhere, `/conflicts` lists the clash as a real one (not a likely copy), and nothing is released.
- **The same stay twice** in one feed (or a UID reused) is merged into one event with one ID; extra nights a reused UID claims are blocked too.
- **The same nights from two sites** show as a conflict, marked a likely copy if one of them is a marked copy.

### Simulated platforms

[src/lab/platform.ts](src/lab/platform.ts) is a made-up booking site in about 150 lines of pure code. It takes bookings and refuses one for a blocked night, cancels, publishes its calendar (with guest names, if told to, as some sites do), imports one calendar *only when told to refresh*, keeps its last import when a download fails or is not a whole calendar, and re-exports imports not at all, under the same IDs, or under new ones. Because it never refreshes by itself, a test decides exactly how late each site is, and in which order everything happens. That is what makes delays and overlaps testable.

[test/two-way.test.ts](test/two-way.test.ts) runs two of them, Airbnb-like and Vrbo-like, against the real API, a real worker reading them over HTTPS through the lab's reader, and a real Postgres. The lab's made-up booking site gained the same import and booking behaviour, and `docker compose run --rm demo two-way` shows a Vrbo guest refused for nights sold on Airbnb.

**How the tests were tested.** Each safeguard was broken on purpose, one at a time, by hand during development (the mutations are not committed): sending a site its own nights (4 tests failed), not passing our own calendar IDs (1), not marking copies (1), serving before every source was read (1), letting a stopped link work (1), honouring a copy mark after the setting was turned off (3), and skipping disabled sources that were never read (1). Each was put back. Approving the wrong release is caught by milestone 6's random search instead, because a forged approval never gets past the API here.

**Interview angle: simulate the other side, and control time.** An integration test against a fake that behaves like the real thing, but only moves when told, turns races and delays into ordinary, repeatable steps.

### Trade-offs

- **The service does not cancel anything on a site.** iCalendar links are one-way files; there is no API for "cancel this booking". A clash is reported for a person, never resolved by software.
- **Slower freeing of nights** after a cancellation, in exchange for never freeing one by mistake. The cost is a few hours of nights that could have been sold.
- **One working calendar per site**, replaced rather than duplicated, so there is never doubt which link a site should have.
- **`copiesImports` is off by default.** Turning it on for a site that does not copy would mark real bookings as copies for up to 6 hours, during which other sites are not told about them. Whether Airbnb or Vrbo copy imports is not confirmed, so the safe default is off.
- **"Last downloaded" is written at most once a minute**, so a site polling often does not turn every read into a write. It lets an operator see a site that stopped refreshing.
- **Removing a source that a calendar is for is refused** (409 `source-has-calendar`) until the calendar is stopped, so a site's link never changes meaning silently. A stopped calendar outlives its source, so its ID is still recognised.
- **No rate limit in the service.** A guess at a secret costs nothing to refuse, and 256 bits cannot be guessed; flood protection belongs at the edge.

## 10. Failure scenarios

| What happens | What the service does | Tested |
|---|---|---|
| A setting is missing or wrong | Exits 1 before listening, naming the setting | yes |
| The port is taken | Exits 1 with the error code only (`EADDRINUSE`), since messages may hold secrets | yes, with the built process |
| An error nothing caught, thrown or rejected | Exits 1 with the code only, never the message or stack | yes, with the built process and a message holding a link |
| SIGTERM with an idle keep-alive connection open | Exits 0 at once instead of waiting for the connection to time out | yes, with the built process |
| SIGTERM with no requests | Exits 0 | yes, also with the built process |
| Several SIGTERMs, or SIGTERM and SIGINT | Stops once, and is not cut short | yes |
| SIGTERM during a request | New connections are refused, the request finishes, its connection closes with the answer, and the process exits 0 | yes |
| SIGTERM during a request that takes too long | Exits 1 when `SHUTDOWN_TIMEOUT_MS` is reached; the platform would end the request anyway | yes |
| A migration fails halfway | Its transaction is rolled back; nothing of it remains, and it is not recorded | yes |
| Two `migrate` runs at once | The second waits for the first however long it takes, then has nothing to do | yes |
| A committed migration is edited | The test against `migrations.lock` fails; a database that ran the old one is refused | yes |
| The database is from a newer release | Refused by `migrate` and by `PostgresStore.open`, and left alone | yes |
| Two syncs of one source commit together | One saves; the other's commit returns false, which `syncSource` reports as `superseded`, and saves nothing | yes, 100 times |
| A commit fails partway | Rolled back: no block of it is saved, and the revision does not move | yes |
| The database cannot be reached | The command exits 1 with only the code (`ECONNREFUSED`), never the URL or password | yes |
| A link's key is missing, or its bytes were changed | "Could not be decrypted", without saying why; re-encryption stops there | yes |
| A link is copied to another source's row | Refused: it was encrypted for the first source only | yes |
| A request without a valid token | 401 on every `/v1` route, before any work | yes, for several routes and kinds of bad token |
| A client retries after a timeout | With the same `Idempotency-Key`, it gets the first answer, and nothing happens twice | yes, also 12 at once |
| The same key with another body | 422, nothing changes | yes |
| A request fails halfway | Its transaction is rolled back, its key too, so it can be retried | yes |
| A link to `localhost`, a private name, an IP address or another port | 400 `invalid-link`, without repeating the link | yes, 7 cases |
| A body that is not JSON, too large, or holds a link where it should not | 400, 413 or 415, without repeating it | yes |
| Many "sync now" requests at once | One queued request; the rest get it back | yes, 10 at once |
| Removing a source that still holds nights | 409: its nights stay closed until each release is approved | yes |
| An approval for nights that changed since they were listed | 404 `release-not-found`; nothing opens | yes |
| The database goes away | `/readyz` says 503, `/healthz` still 200; API calls get a bare 500 and the log the error's class only | yes |
| The database is not migrated at start | The process exits 1 before listening | yes, with the built process |
| Every pool connection held by a transaction that needs another | Was a deadlock; now every query in a transaction uses its connection | yes, the test that found it |
| Many requests reuse expired idempotency keys at once | Each cleans up only rows no one else has locked: no deadlock | yes, 10 at once |
| A source is removed and added again | It starts as never read, with no history | yes |
| A wrong type in a body, such as `null` for `enabled` | 400, nothing changes | yes |
| A cursor that was tampered with | 400 `invalid-cursor`, never a 500 | yes |
| A calendar times out again and again | Recorded each time; the next read waits longer each time, with jitter; every night stays | yes, 4 in a row |
| A job fails for the service's own reasons | Tried again with backoff, up to 5 tries, then `failed`, each try's code kept | yes |
| A worker is killed (`kill -9`) in the middle of a read | Nothing changed; when its lease runs out, another worker takes the job | yes, with the built process |
| A worker stalls past its lease, then wakes up with an old calendar | Its save is refused: the lease token is no longer its own | yes |
| A worker is stopped (SIGTERM) in the middle of a read | The job goes back to the queue untouched; exit 0 | yes, with the built process |
| The database fails in the middle of saving an approved release | Rolled back whole; the retry reads again, then opens it | yes |
| A source is removed while its calendar is read | Nothing is saved for it; no block is left behind | yes |
| Thirty sources, four workers, each with its own connections | Each source read exactly once | yes |
| One calendar hangs, another fails, a third breaks the code | The other sources and properties are synced regardless | yes |
| A newer request arrives in the very moment a job is given back | The job hands over to it, and does not stay taken | yes |
| A source is removed just as a worker saves for it | No deadlock: both lock the source first | yes |
| Recording fails after an approved release was saved | The retry still reports `released: true` | yes |
| The network to the database stalls (nothing refused, nothing answered) | `/metrics` and `/v1/status` still answer within 2 s, saying the database is away; a stuck reading holds one connection, not one per scrape | yes, through a proxy that stops forwarding |
| The database is stuck while a worker runs | The worker stays live (its loop turns) but not ready | yes |
| The API starts to shut down | Its operations-port `/readyz` turns 503 at once | yes |
| The database goes away | `/readyz` 503 within seconds, liveness stays 200, `database_up` 0 and the state gauges absent; all back without a restart | yes, through a proxy that is cut |
| A connection drops in the middle of a transaction | The next query fails; the pool discards the connection; the process carries on | yes (it used to exit) |
| A worker's loop hangs | Its `/healthz` turns 503 after a minute, and the platform restarts it | yes |
| A worker stops cleanly | Its heartbeat row is removed at once, so it is not counted as alive | yes, with the built process |
| A request ID with a link in it | Replaced with a new one: never logged | yes |
| A request for an unknown URL | Counted as `route="unmatched"`: no new series per URL | yes |
| A link, a token or a guest's name reaching a log | The check that ends every API and worker test fails | yes |
| Too many test files at once | Was Postgres error 53300, too many connections; the tests now run four files at a time | yes |
| A source has ten or more attempts | Was: the history listed them in text order, so the newest went missing from the top. Now sorted by number | yes, twelve attempts (found by the Docker lab) |
| Postgres restarts under the running lab | The API and workers reconnect on their own, without a restart; the next sync works | yes, in the lab |
| A worker container is killed | The other carries on; `up` brings it back | yes, in the lab |
| `docker compose up` a second time | Secrets and data are kept; migrations have nothing to do | yes, in the lab |
| A secret is set both as a variable and as a file | The process exits 1, naming the setting | yes |
| A calendar host other than the lab's, in lab mode | Read by the library, with all its checks | yes |
| The booking site presents a certificate from another CA | Refused (`network`): only the lab's CA is trusted | yes |
| The lab's booking site redirects | Not followed: reported as an HTTP failure | yes |
| Midnight passes while the lab runs | Was: the made-up bookings, counted from today, all moved by a day, and the service rightly held every old night as a release. Now they count from the lab's first day | yes, found by the stack test after midnight |
| A real calendar link is added in the lab | Refused at every read (`host-not-allowed`): lab mode reads only its own site | yes |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` is set on a worker | Ignored: certificate checks are on outright, as in the library | yes |
| A lab certificate's random serial starts with a zero byte | Was invalid DER, about one setup in 128; now never | yes, 300 certificates |
| Setup is stopped halfway, or a certificate file is damaged | Files are written whole or not at all; a certificate that will not parse is made again | yes |
| A lab read stalls, is cancelled, or is cut in the middle of the body | `timeout`, `cancelled` or `cut-short`, as the library reports them | yes |
| A calendar fault of any of 18 kinds (statuses, slow, hang, sign-in page, half file, reset, empty, garbage, stale copy, redirect, too large) | Reported by its code; nothing opens; the next whole read recovers by itself | yes, each end to end over HTTPS, and as drills in the lab |
| An old cached copy, without a booking made since | Looks like a cancellation, so the nights stay held and a release waits | yes |
| Duplicated events and a UID reused for other dates | Reported as issues; the extra nights are blocked; afterwards they wait for approval | yes, in process and in the lab |
| `Retry-After` on a 503 or 429 | The next scheduled read waits at least that long | yes |
| The database is cut while a worker reads | The save fails and rolls back, the job is retried, saved once; nothing stays claimed | yes, through a proxy |
| The database is stopped for 60 s during a run | No finished attempt lost, no night opened; the API ready 0.5 s after Postgres starts, the first read 2 s after that | yes, in the lab |
| A worker is cut off for good while holding a job | Another worker takes it after the lease; one `lease-expired` failure recorded | yes |
| A worker is killed (SIGKILL) during a run | Its jobs are taken back after their 60 s lease; all read about 66 s after the kill | yes, in the lab |
| 60 calendars on 4 workers under mixed faults | Never two reads of one calendar at once; every job ends | yes |
| 20 identical sync requests or approvals at once | One job; a release opened and counted once; a late approval gets 404 | yes |
| Stale, forged or misdirected approvals, in random order with broken feeds | Nothing opens except the release approved exactly | yes, 12 seeded runs of 30 steps; and shown to catch a broken check |
| The clock jumps 40 days forward during an outage | Nothing opens | yes |
| A guest cancels on one site | The nights stay in every other site's calendar until a person approves; then they leave | yes, with two simulated sites |
| A forged approval for those nights | 404; the other site's calendar is unchanged | yes |
| A site is sent its own nights | Never: each calendar names its destination and leaves it out | yes; and shown to catch it when broken |
| A site sends our events back under our IDs | Recognised and skipped; nothing is held twice | yes |
| A site sends our events back under its own IDs | Marked as copies when `copiesImports` is on: held here, never published; without it, a second approval is needed | yes, both ways |
| Two sites take a booking for the same nights before either has imported the other's | Both kept, both published to the other site, a real conflict listed; nothing released | yes |
| A site's calendar is down | Its nights are still sent to every other site | yes |
| Our database is away when a site downloads | 503 with `Retry-After`, never an empty calendar; the site keeps its last copy | yes, through a cut proxy |
| A source that belongs in a calendar has never been read | That calendar answers 503 until it has | yes |
| Our calendar reaches a site cut short | The site keeps its last good copy | yes, in the simulated site |
| A link is replaced or stopped | The old one answers the same 404 as a made-up one, at once; the events keep their IDs under the new link | yes |
| A calendar link reaching a log, the database or a stored answer | Only its hash is stored; creating one with an `Idempotency-Key` is refused; every test searches the logs | yes |
| A guest's name in a site's calendar | Never in any published calendar: every line of every file is checked | yes |
| A booking next to another | Merged into one event: that one event gets a new ID, the others keep theirs | yes |
| A real booking is wrongly marked a copy, then the site's `copiesImports` is turned off or the source disabled | Published at once; the mark itself expires after the grace period (was: kept for ever, found by the review) | yes |
| A disabled source was never read | Calendars that include it answer 503 (was: its nights were sent as free, found by the review) | yes |
| A source with a working calendar is removed | 409 `source-has-calendar`; after the calendar is stopped, removal works and the calendar's ID stays recognised | yes |
| A stay's last night, just after midnight UTC | Kept until the night is over in the property's time zone | yes |
| 30 calendars asked for at once near the limit | Exactly as many as the limit allows | yes |

## Ready for a cloud

Nothing is deployed, and nothing costs money. But the service is built so that deploying it later is configuration, not a rewrite:

- **Config in the environment**, so a platform's settings and secret store can supply it.
- **No state in the process.** Everything will live in Postgres, so any number of copies can run and any can be stopped.
- **Logs to standard output** as JSON lines (from milestone 2), which every platform collects.
- **Health endpoints and SIGTERM handling** for the platform's probes and deploys, and **metrics** on an operations port for Prometheus (milestone 4).
- **An image** that runs as non-root on a read-only file system, and **secrets read from files**, as platforms mount them (milestone 5).
- **Migrations as their own command** (milestone 1), run once per release, not by every process at start, where two copies would race.
- **Plain Postgres**, no extensions, so a managed database works.

[DEPLOYMENT.md](DEPLOYMENT.md) says how it would be deployed (a container platform with managed Postgres, or one VM with Compose), what each would cost, the release steps, backups, and what must be reviewed first. It also names a gap found while writing it: readiness requires exactly this release's migrations, so a rolling release would briefly take the old API copies out of service.

## 11. Questions to practise

1. Why should `/healthz` not check the database? What should?
2. What happens to in-flight requests during a rolling deploy, and how does a service avoid dropping them?
3. Why bind to `127.0.0.1` by default? When is `0.0.0.0` correct?
4. Why must an error about a setting not include its value?
5. What does "functional core, imperative shell" buy you in testing?
6. Why use a dependency through its published package rather than its source, even in the same repository?
7. Why does `update … where revision = $loaded` prevent two winners, when "select, compare, then update" does not?
8. What can go wrong if one `load` uses two statements under read committed?
9. What is a lost update, and two ways to prevent one?
10. Why is a migration that already ran never edited? How would you rename a column without downtime?
11. Why must a GCM IV never repeat, and why bind the row's ID as associated data?
12. Where should encryption keys live, and what does envelope encryption add?
13. When are mocks of a database not enough?
14. Why return 202 for "sync now", and what should the client do next?
15. Why may an API token be stored as a plain SHA-256 hash, when a password may not?
16. Why compare secrets in constant time? What does a timing difference reveal?
17. How do idempotency keys work, and why must the work and the stored answer share one transaction?
18. Why refuse a reused key with a different body instead of replaying?
19. Keyset or offset pagination: what goes wrong with offset as rows are added?
20. Why refuse unknown fields in a request instead of dropping them?
21. Why can a response schema protect against leaks that a code review misses?
22. How can a connection pool deadlock, and how do you prevent it?
23. What should an error response never contain, and why?
24. What goes wrong when a cursor holds a time with less precision than the database?
25. Why is a plain hash of a secret-bearing body not enough to store?
26. How does `for update skip locked` let many workers share a queue? What does `skip locked` give up?
27. What is a lease, and why is a lease alone not enough? What is a fencing token?
28. Why should a feed being down and a worker crashing be retried differently?
29. What is jitter for? What happens without it after a database restart?
30. When is a database a good enough queue, and when would you reach for something else?
31. How would you prove that a crash can never open a blocked night?
32. What is the difference between liveness and readiness? Why must liveness not check the database?
33. Should an API's readiness depend on its workers? What would happen if it did?
34. Why build log lines from known-safe fields instead of scrubbing secrets out of them?
35. What is metric cardinality, and how could one careless label take Prometheus down?
36. Why read gauges like queue depth from the database instead of counting them in each worker?
37. Why report a gauge as absent rather than zero when it cannot be read?
38. How does a request ID let you follow a request across processes? Why check one that a client sends?
39. Why can an `error` event crash a Node process, and how did it nearly crash this one on a database blip?
40. What does a multi-stage Docker build keep out of the final image, and why does it matter?
41. Why pin a container image by digest rather than by tag?
42. Why should `.dockerignore` be an allowlist?
43. Why pass secrets to a container as files rather than environment variables?
44. What does `depends_on: condition: service_healthy` give you that plain `depends_on` does not? What makes a health check meaningful?
45. Why run migrations as a separate one-shot step, and why must that step be idempotent?
46. How would you let a service reach one private host for testing without weakening its protection against server-side request forgery?
47. In `select id::text … order by id`, which `id` is sorted? Why did no test catch it, and what did?
48. What do `read_only`, `cap_drop: ALL` and `no-new-privileges` each prevent?
49. How do you test that a failure can never cause a bad outcome, rather than that the code took a certain branch?
50. Why can't the service tell a stale cached calendar from a real cancellation, and what should it do about it?
51. What is property-based testing? Why seed the random generator, and how do you know the property test can fail at all?
52. How would you simulate a database outage in a test without stopping the database other tests use?
53. After a worker is killed, what decides how long its jobs wait? What do you trade by shortening it?
54. A benchmark says 400 calendars a second. What would you ask before believing it means anything in production?
55. Why measure queue wait and job time separately?
56. Why keep slow end-to-end drills out of every CI run, and how do you stop them from rotting?
57. Why does a strict "exactly these migrations" readiness check conflict with rolling deploys, and how would you fix it?
58. What should a backup strategy for this service protect most, and why is a backup without its encryption keys useless by design?
59. Why does each booking site get its own outbound calendar? What goes wrong if Airbnb is sent its own bookings?
60. Why must a calendar service answer 503 rather than an empty file when it is unsure? What does an empty file tell the site?
61. A secret in a URL is weaker than one in a header. Why use one anyway here, and what do you do to make up for it?
62. Why store a 256-bit link secret as a plain SHA-256, when passwords need a slow, salted hash?
63. Why refuse an `Idempotency-Key` on the route that creates a secret, instead of ignoring it?
64. How do you give events IDs that stay the same between downloads without storing them? What does that cost when two stays merge?
65. Two sites re-export what they import under new IDs. Walk through how a cancelled stay could live for ever, and the three things that stop it here.
66. A guest books the same night on two sites within minutes. What can a calendar-sync service do about it, and what must it not promise?
67. Why should a cancellation reach other sites only after a person approves? What does that cost the owner?
68. How do you test behaviour that depends on another system's delays, such as a site refreshing every few hours?
