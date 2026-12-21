# Learning guide: the Rental Sync service

How the service is built and why, what it costs, what can go wrong, and the ideas an interviewer may ask about. It grows with each milestone. The library's own decisions are in [ARCHITECTURE.md](../ARCHITECTURE.md); this guide refers to them by number.

**Covered so far: milestone 0, the skeleton, and milestone 1, Postgres storage.**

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

## 4. Failure scenarios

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

## Ready for a cloud

Nothing is deployed, and nothing costs money. But the service is built so that deploying it later is configuration, not a rewrite:

- **Config in the environment**, so a platform's settings and secret store can supply it.
- **No state in the process.** Everything will live in Postgres, so any number of copies can run and any can be stopped.
- **Logs to standard output** as JSON (milestone 4), which every platform collects.
- **Health endpoints and SIGTERM handling** for the platform's probes and deploys.
- **Migrations as their own command** (milestone 1), run once per release, not by every process at start, where two copies would race.
- **Plain Postgres**, no extensions, so a managed database works.

A short `DEPLOYMENT.md` in milestone 5 will map this to real platforms and their costs.

## 5. Questions to practise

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
