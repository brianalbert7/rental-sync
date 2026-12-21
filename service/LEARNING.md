# Learning guide: the Rental Sync service

How the service is built and why, what it costs, what can go wrong, and the ideas an interviewer may ask about. It grows with each milestone. The library's own decisions are in [ARCHITECTURE.md](../ARCHITECTURE.md); this guide refers to them by number.

**Covered so far: milestone 0, the skeleton.**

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

## 3. Failure scenarios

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

## Ready for a cloud

Nothing is deployed, and nothing costs money. But the service is built so that deploying it later is configuration, not a rewrite:

- **Config in the environment**, so a platform's settings and secret store can supply it.
- **No state in the process.** Everything will live in Postgres, so any number of copies can run and any can be stopped.
- **Logs to standard output** as JSON (milestone 4), which every platform collects.
- **Health endpoints and SIGTERM handling** for the platform's probes and deploys.
- **Migrations as their own command** (milestone 1), run once per release, not by every process at start, where two copies would race.
- **Plain Postgres**, no extensions, so a managed database works.

A short `DEPLOYMENT.md` in milestone 5 will map this to real platforms and their costs.

## 4. Questions to practise

1. Why should `/healthz` not check the database? What should?
2. What happens to in-flight requests during a rolling deploy, and how does a service avoid dropping them?
3. Why bind to `127.0.0.1` by default? When is `0.0.0.0` correct?
4. Why must an error about a setting not include its value?
5. What does "functional core, imperative shell" buy you in testing?
6. Why use a dependency through its published package rather than its source, even in the same repository?
