# Learning guide: the Rental Sync service

How the service is built and why, what it costs, what can go wrong, and the ideas an interviewer may ask about. It grows with each milestone. The library's own decisions are in [ARCHITECTURE.md](../ARCHITECTURE.md); this guide refers to them by number.

**Covered so far: milestone 0, the skeleton; milestone 1, Postgres storage; milestone 2, the REST API.**

## 1. The shape

```
             ┌──────────────── service/ ────────────────┐
 HTTP ─────► │ API process ──┐                          │
             │               ├──► Postgres (milestone 1)│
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

## 5. Failure scenarios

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

## Ready for a cloud

Nothing is deployed, and nothing costs money. But the service is built so that deploying it later is configuration, not a rewrite:

- **Config in the environment**, so a platform's settings and secret store can supply it.
- **No state in the process.** Everything will live in Postgres, so any number of copies can run and any can be stopped.
- **Logs to standard output** as JSON lines (from milestone 2), which every platform collects.
- **Health endpoints and SIGTERM handling** for the platform's probes and deploys.
- **Migrations as their own command** (milestone 1), run once per release, not by every process at start, where two copies would race.
- **Plain Postgres**, no extensions, so a managed database works.

A short `DEPLOYMENT.md` in milestone 5 will map this to real platforms and their costs.

## 6. Questions to practise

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
