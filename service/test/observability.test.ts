/** Logs, probes and metrics: what an operator sees, and that it never shows a secret. */

import { request as httpRequest } from "node:http";
import { createServer, type Server, Socket } from "node:net";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { readiness } from "../src/app.js";
import { readMigrations } from "../src/db/migrations.js";
import { createPool } from "../src/db/pool.js";
import { Worker } from "../src/jobs/worker.js";
import { createLogger, requestIdFrom, safeError } from "../src/observability/log.js";
import { newRegistry, Registry, workerMetrics } from "../src/observability/metrics.js";
import { close, listen, opsServer } from "../src/observability/ops.js";
import { type Api, LINK, NOW, newSource, startApi } from "./support/api.js";
import { calendar, stay } from "./support/contract.js";
import { expectNothingSensitive, secretsOfLink } from "./support/exposure.js";

const SOURCES = "/v1/properties/beach/sources";
const GUEST_UID = "jane.guest-4821@bookings.example.com";
const GUEST = stay(GUEST_UID, "2027-08-01", "2027-08-05", "SUMMARY:Jane Guest (4821)");
const SECRETS = [
  ...secretsOfLink(newSource().link),
  ...secretsOfLink(LINK),
  GUEST_UID,
  "Jane Guest",
];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step().catch(() => {});
});

/** One sample's value from Prometheus text, or undefined if absent. */
function sample(
  text: string,
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  const wanted = Object.entries(labels).map(([key, value]) => `${key}="${value}"`);
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) continue;
    const match = /^([a-z_:]+)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!match || match[1] !== name) continue;
    const have = match[2] ? match[2].split(",") : [];
    if (wanted.every((pair) => have.includes(pair)) && have.length === wanted.length) {
      return Number(match[3]);
    }
  }
  return undefined;
}

/** A worker on the API's database, reading synthetic calendars by source ID. */
function workerFor(api: Api, feeds: Map<string, () => Promise<string>>, registry = new Registry()) {
  let logs = "";
  const worker = new Worker({
    pool: api.pool,
    keys: api.keys,
    store: api.store,
    pollMs: 20,
    leaseMs: 3_000,
    now: () => NOW,
    log: createLogger({
      level: "debug",
      component: "worker",
      stream: new Writable({
        write(chunk, _encoding, done) {
          logs += chunk;
          done();
        },
      }),
    }),
    metrics: workerMetrics(registry),
    inputFor: (source) => ({
      read: () => (feeds.get(source.id) ?? (() => Promise.resolve(calendar())))(),
    }),
  });
  cleanup.push(() => worker.stop(1_000));
  return { worker, registry, logs: () => logs };
}

describe("logs", () => {
  it("replaces a field that should never have been logged, as a second guard", () => {
    let out = "";
    const log = createLogger({
      level: "info",
      component: "api",
      stream: {
        write: (line: string) => {
          out += line;
        },
      },
    });
    log.info({
      link: LINK,
      url: LINK,
      source: { link: LINK, token: "rsk_x", summary: "Jane Guest" },
      headers: { authorization: "Bearer rsk_x" },
      uid: GUEST_UID,
    });
    expectNothingSensitive(out, [...SECRETS, "rsk_x"]);
    expect(JSON.parse(out)).toMatchObject({
      link: "[redacted]",
      source: { link: "[redacted]", token: "[redacted]", summary: "[redacted]" },
      headers: "[redacted]",
    });
  });

  it("logs an error by its class and code only: its message can hold a link", () => {
    const error = Object.assign(new TypeError(`fetch failed for ${LINK}`), { code: "ECONNRESET" });
    expect(safeError(error)).toEqual({ name: "TypeError", code: "ECONNRESET" });
    expect(safeError(Object.assign(new Error("x"), { code: LINK }))).toEqual({
      name: "Error",
      code: "error",
    });
    expect(safeError("a string")).toEqual({ name: "Error", code: "error" });
  });

  it("never takes a log line's message from an error, nor formats values into one", () => {
    let out = "";
    const log = createLogger({
      level: "info",
      component: "api",
      stream: {
        write: (line: string) => {
          out += line;
        },
      },
    });
    const error = Object.assign(new Error(`could not read ${LINK}`), { code: "ECONNRESET" });
    log.error(error);
    log.warn({ err: error });
    log.error(error, "read failed");
    // As some of Fastify's own warnings do.
    log.warn("Reply was already sent for %s", LINK);
    log.warn({ event: "x" }, "route %s", LINK);
    expectNothingSensitive(out, SECRETS);
    const lines = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.msg)).toEqual([
      "error",
      "error",
      "read failed",
      "Reply was already sent for %s",
      "route %s",
    ]);
    expect(lines[0].err).toEqual({ name: "Error", code: "ECONNRESET" });
  });

  it("takes the caller's request ID only if it is safe to log", () => {
    const fresh = () => "new";
    expect(requestIdFrom("trace-1234.abc:9", fresh)).toBe("trace-1234.abc:9");
    for (const bad of [LINK, "a b", "x\ny", "", "a".repeat(65), undefined, ["a", "b"]]) {
      expect(requestIdFrom(bad, fresh)).toBe("new");
    }
  });

  it("follows one request from the API into the worker's lines by its request ID", async () => {
    const api = await startApi();
    await api.call("POST", SOURCES, { body: newSource() });
    const asked = await api.call("POST", `${SOURCES}/airbnb/sync-requests`, {
      headers: { "x-request-id": "client-trace-77" },
    });
    expect(asked.statusCode).toBe(202);
    expect(asked.headers["x-request-id"]).toBe("client-trace-77");
    // A request ID that is not safe is replaced, and the new one is sent back.
    const other = await api.call("GET", "/v1/status", { headers: { "x-request-id": LINK } });
    expect(other.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);

    const feeds = new Map([["beach/airbnb", () => Promise.resolve(calendar(GUEST))]]);
    const { worker, logs } = workerFor(api, feeds);
    expect(await worker.runOnce()).toBe(1);

    const apiLine = api
      .logs()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((line) => line.route?.endsWith("/sync-requests"));
    const workerLines = logs()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(apiLine).toMatchObject({ request: "client-trace-77", component: "api" });
    // The API ties the request to the job it queued, by the job's ID.
    const queuedLine = api
      .logs()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((line) => line.event === "job-queued");
    expect(queuedLine).toMatchObject({
      request: "client-trace-77",
      job: asked.json().id,
      created: true,
    });
    expect(workerLines.map((line) => [line.event, line.request])).toEqual([
      ["sync-attempt", "client-trace-77"],
      ["job-done", "client-trace-77"],
    ]);
    expect(workerLines[0]).toMatchObject({
      component: "worker",
      source: "beach/airbnb",
      kind: "sync",
      try: 1,
      result: "complete",
      failure: null,
      issues: [],
      changes: 1,
      ms: expect.any(Number),
    });
    expectNothingSensitive(`${api.logs()}\n${logs()}`, SECRETS);
  });
});

describe("metrics", () => {
  it("counts requests by route pattern: never a URL, so a scan cannot add a series per path", async () => {
    const registry = newRegistry("api");
    const api = await startApi({ metrics: registry });
    await api.call("POST", SOURCES, { body: newSource() });
    await api.call("GET", `${SOURCES}/airbnb`);
    await api.call("GET", `${SOURCES}/airbnb?x=${encodeURIComponent(LINK)}`);
    await api.call("GET", `/not/a/route/${encodeURIComponent(LINK)}`);
    await api.call("GET", "/v1/sources", { as: null });

    const text = await registry.metrics();
    const route = "/v1/properties/:propertyId/sources/:name";
    expect(
      sample(text, "rental_sync_http_requests_total", { method: "GET", route, status: "200" }),
    ).toBe(2);
    expect(
      sample(text, "rental_sync_http_requests_total", {
        method: "GET",
        route: "unmatched",
        status: "404",
      }),
    ).toBe(1);
    expect(
      sample(text, "rental_sync_http_requests_total", {
        method: "GET",
        route: "/v1/sources",
        status: "401",
      }),
    ).toBe(1);
    expect(text).toContain('rental_sync_build_info{component="api",version="');
    expect(text).toContain("process_resident_memory_bytes");
    expectNothingSensitive(text, SECRETS);
  });

  it("shows a failing feed as unavailable with its code, and its source as stale once the time passes", async () => {
    let now = NOW;
    const registry = newRegistry("api");
    const api = await startApi({ metrics: registry, now: () => now });
    await api.call("POST", SOURCES, { body: newSource("airbnb", { everyMinutes: 60 }) });
    await api.call("POST", SOURCES, { body: newSource("vrbo") });

    const feeds = new Map<string, () => Promise<string>>([
      ["beach/airbnb", () => Promise.resolve(calendar(GUEST))],
      ["beach/vrbo", () => Promise.resolve(calendar())],
    ]);
    const work = workerFor(api, feeds);
    expect(await work.worker.runOnce()).toBe(2);
    let text = await registry.metrics();
    expect(sample(text, "rental_sync_database_up")).toBe(1);
    expect(sample(text, "rental_sync_sources", { freshness: "current" })).toBe(2);
    expect(sample(text, "rental_sync_nights_held", { source: "beach/airbnb" })).toBe(4);
    expect(
      sample(text, "rental_sync_source_consecutive_failures", { source: "beach/airbnb" }),
    ).toBe(0);

    // The calendar times out from now on.
    const { CalendarUnavailable } = await import("rental-sync");
    feeds.set("beach/airbnb", () =>
      Promise.reject(new CalendarUnavailable({ code: "timeout", retryable: true })),
    );
    await api.pool.query(
      "update sync_sources set state = jsonb_set(state, '{nextAttemptAt}', '\"2000-01-01T00:00:00Z\"')",
    );
    await work.worker.runOnce();

    const workerText = await work.registry.metrics();
    expect(
      sample(workerText, "rental_sync_sync_attempts_total", {
        result: "unavailable",
        failure: "timeout",
      }),
    ).toBe(1);
    expect(
      sample(workerText, "rental_sync_sync_attempts_total", {
        result: "complete",
        failure: "none",
      }),
    ).toBe(3);
    text = await registry.metrics();
    expect(
      sample(text, "rental_sync_source_consecutive_failures", { source: "beach/airbnb" }),
    ).toBe(1);
    // Every night stays held.
    expect(sample(text, "rental_sync_nights_held", { source: "beach/airbnb" })).toBe(4);

    // Six hours on (three missed reads, and never under six hours), it is stale.
    now = new Date(NOW.getTime() + 6 * 3_600_000 + 60_000);
    text = await registry.metrics();
    expect(sample(text, "rental_sync_sources", { freshness: "stale" })).toBe(2);
    expectNothingSensitive(`${text}\n${workerText}\n${work.logs()}`, SECRETS);
  });

  it("counts jobs, releases waiting and live workers from the database, whichever process asks", async () => {
    const registry = newRegistry("api");
    const api = await startApi({ metrics: registry });
    await api.call("POST", SOURCES, { body: newSource() });
    const feeds = new Map([["beach/airbnb", () => Promise.resolve(calendar(GUEST))]]);
    const work = workerFor(api, feeds);
    await work.worker.runOnce();
    // The guest's stay is cancelled: its release waits for a person.
    feeds.set("beach/airbnb", () => Promise.resolve(calendar()));
    await api.call("POST", `${SOURCES}/airbnb/sync-requests`);
    await work.worker.runOnce();
    // A request that waits, and nobody to take it.
    await api.call("POST", `${SOURCES}/airbnb/sync-requests`);

    let text = await registry.metrics();
    expect(sample(text, "rental_sync_releases_waiting", { source: "beach/airbnb" })).toBe(1);
    expect(sample(text, "rental_sync_jobs", { kind: "sync", status: "queued" })).toBe(1);
    expect(sample(text, "rental_sync_queue_oldest_ready_seconds")).toBeGreaterThanOrEqual(0);
    expect(sample(text, "rental_sync_workers_alive")).toBe(1);

    const status = await api.call("GET", "/v1/status");
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      workersAlive: 1,
      jobs: { queued: { sync: 1, approve: 0 }, running: { sync: 0, approve: 0 } },
      sources: { current: 1, incomplete: 0, stale: 0, "never-read": 0, disabled: 0 },
      nightsHeld: 4,
      releasesWaiting: 1,
    });
    expect((await api.call("GET", "/v1/status", { as: null })).statusCode).toBe(401);

    // A worker that stops cleanly is no longer counted.
    work.worker.start();
    await work.worker.stop(1_000);
    text = await registry.metrics();
    expect(sample(text, "rental_sync_workers_alive")).toBe(0);
  });
});

/**
 * A TCP proxy in front of Postgres, so a test can take the database away from
 * one pool and give it back, without stopping the server the other tests use.
 */
async function proxyTo(target: string) {
  const url = new URL(target);
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  let port = 0;
  let stalled = false;
  const start = async () => {
    server = createServer((client) => {
      sockets.add(client);
      client.on("error", () => {});
      client.on("close", () => sockets.delete(client));
      // A stalled network: the connection is taken, and nothing ever comes back.
      if (stalled) return;
      const upstream = new Socket();
      upstream.connect(Number(url.port), url.hostname);
      client.pipe(upstream).pipe(client);
      for (const socket of [upstream]) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
      }
    });
    await new Promise<void>((resolve) => (server as Server).listen(port, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  };
  await start();
  const through = new URL(target);
  through.hostname = "127.0.0.1";
  through.port = String(port);
  return {
    url: through.href,
    /** The database is gone: open connections drop, new ones are refused. */
    cut: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    },
    restore: start,
    /** The network stalls: nothing is refused or reset, nothing more arrives. */
    stall: () => {
      stalled = true;
      for (const socket of sockets) {
        socket.unpipe();
        socket.pause();
      }
    },
  };
}

/** GET (or another method) on a local port: status, and body as text. */
function get(
  port: number,
  path: string,
  method = "GET",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("probes", () => {
  it("turns /readyz 503 within 10 s of losing the database, and 200 again when it is back, without a restart", async () => {
    const registry = newRegistry("api");
    let proxy: Awaited<ReturnType<typeof proxyTo>> | null = null;
    const api = await startApi({
      metrics: registry,
      pool: async (url) => {
        proxy = await proxyTo(url);
        return createPool(proxy.url, { max: 2 });
      },
    });
    const ready = async () => (await api.app.inject({ method: "GET", url: "/readyz" })).statusCode;
    expect(await ready()).toBe(200);
    expect(sample(await registry.metrics(), "rental_sync_database_up")).toBe(1);

    await (proxy as unknown as { cut(): Promise<void> }).cut();
    const lost = Date.now();
    await expect.poll(ready, { timeout: 10_000, interval: 100 }).toBe(503);
    expect(Date.now() - lost).toBeLessThan(10_000);
    // Liveness does not depend on the database: restarting would not help.
    expect((await api.app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
    const down = await registry.metrics();
    expect(sample(down, "rental_sync_database_up")).toBe(0);
    // Gauges are left out, not shown with old values that look current.
    expect(sample(down, "rental_sync_workers_alive")).toBeUndefined();
    expect((await api.call("GET", "/v1/status")).statusCode).toBe(503);

    await (proxy as unknown as { restore(): Promise<void> }).restore();
    await expect.poll(ready, { timeout: 10_000, interval: 100 }).toBe(200);
    const up = await registry.metrics();
    expect(sample(up, "rental_sync_database_up")).toBe(1);
  }, 30_000);

  it("survives the database dropping a connection in the middle of a transaction", async () => {
    const api = await startApi();
    const proxy = await proxyTo(api.url);
    const pool = createPool(proxy.url, { max: 1 });
    cleanup.push(() => pool.end());
    const { inTransaction } = await import("../src/db/queryable.js");
    // Between two queries the connection is held but idle: that is when a
    // drop used to end the process with an uncaught error.
    const work = inTransaction(pool, async (db) => {
      await db.query("select 1");
      await proxy.cut();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await db.query("select 2");
    });
    await expect(work).rejects.toThrow();
    // The broken connection was thrown away: once the database is back, the
    // same pool works.
    await proxy.restore();
    expect((await pool.query("select 3 as n")).rows).toEqual([{ n: 3 }]);
  });

  it("answers metrics and status within seconds when the network to the database stalls", async () => {
    const registry = newRegistry("api");
    let proxy: Awaited<ReturnType<typeof proxyTo>> | null = null;
    let served: ReturnType<typeof createPool> | null = null;
    const api = await startApi({
      metrics: registry,
      pool: async (url) => {
        proxy = await proxyTo(url);
        served = createPool(proxy.url, { max: 4 });
        return served;
      },
    });
    const stuck = proxy as unknown as { stall(): void; cut(): Promise<void> };
    // Let the cut end whatever is still waiting once the test is done.
    cleanup.push(() => stuck.cut());
    expect(sample(await registry.metrics(), "rental_sync_database_up")).toBe(1);
    stuck.stall();

    for (let scrape = 0; scrape < 3; scrape++) {
      const started = Date.now();
      const text = await registry.metrics();
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(sample(text, "rental_sync_database_up")).toBe(0);
      expect(sample(text, "rental_sync_workers_alive")).toBeUndefined();
      // Process metrics are still there: one stuck query does not cost the scrape.
      expect(text).toContain("process_resident_memory_bytes");
    }
    // The stuck reading is not started again at every scrape: it would hold
    // one more connection each time, until the pool ran dry.
    expect((served as unknown as { totalCount: number }).totalCount).toBeLessThanOrEqual(1);

    const started = Date.now();
    expect((await api.call("GET", "/v1/status")).statusCode).toBe(503);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(api.logs()).toContain('"code":"timed-out"');
  }, 30_000);

  it("keeps a worker live, but not ready, while its database is stuck", async () => {
    const api = await startApi();
    const proxy = await proxyTo(api.url);
    const pool = createPool(proxy.url, { max: 6 });
    cleanup.push(() => pool.end());
    cleanup.push(() => proxy.cut());
    const worker = new Worker({
      pool,
      keys: api.keys,
      store: api.store,
      pollMs: 20,
      housekeepingTimeoutMs: 200,
      healthWindowMs: 1_000,
    });
    cleanup.push(() => worker.stop(500));
    worker.start();
    await expect.poll(() => worker.health().ready, { timeout: 5_000 }).toBe(true);

    proxy.stall();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // Its loop still turns, so restarting it would not help; it is simply
    // not doing work.
    expect(worker.health()).toEqual({ live: true, ready: false });
  });

  it("calls the API not ready on its operations port from the moment it starts to close", async () => {
    const api = await startApi();
    const ready = readiness(api.app, api.pool, readMigrations());
    expect(await ready()).toBe(true);
    await api.app.close();
    expect(await ready()).toBe(false);
  });

  it("serves /healthz, /readyz and /metrics on the operations port, and nothing else", async () => {
    let live = true;
    let ready: boolean | Error = true;
    const registry = newRegistry("worker");
    const server = opsServer({
      live: () => live,
      ready: () => {
        if (ready instanceof Error) throw ready;
        return ready;
      },
      registry,
    });
    await listen(server, "127.0.0.1", 0);
    cleanup.push(() => close(server));
    const port = (server.address() as { port: number }).port;

    expect(await get(port, "/healthz")).toEqual({ status: 200, body: '{"status":"ok"}' });
    expect(await get(port, "/readyz?verbose=1")).toEqual({ status: 200, body: '{"status":"ok"}' });
    const metrics = await get(port, "/metrics");
    expect(metrics.status).toBe(200);
    expect(metrics.body).toContain('rental_sync_build_info{component="worker"');
    expect((await get(port, "/metrics", "HEAD")).body).toBe("");

    live = false;
    ready = false;
    expect((await get(port, "/healthz")).status).toBe(503);
    expect((await get(port, "/readyz")).status).toBe(503);
    // A check that throws is "not ready", never a crash or a 500.
    ready = new Error(LINK);
    expect(await get(port, "/readyz")).toEqual({ status: 503, body: '{"status":"unavailable"}' });

    expect((await get(port, "/")).status).toBe(404);
    expect((await get(port, "/v1/status")).status).toBe(404);
    expect((await get(port, "/metrics", "POST")).status).toBe(405);
  });

  it("calls a worker live while its loop goes round, and ready while it reaches the database", async () => {
    const api = await startApi();
    const { worker } = workerFor(api, new Map());
    expect(worker.health()).toEqual({ live: false, ready: false });
    worker.start();
    await expect.poll(() => worker.health().ready, { timeout: 5_000 }).toBe(true);
    expect(worker.health().live).toBe(true);
    // A loop that has not gone round for a minute is stuck: restart it.
    expect(worker.health(Date.now() + 61_000)).toEqual({ live: false, ready: false });
    await worker.stop(1_000);
    // Stopping: not ready for work, but not to be restarted either.
    expect(worker.health()).toEqual({ live: true, ready: false });
  });
});
