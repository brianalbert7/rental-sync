/** The built worker process: killed outright, and stopped with SIGTERM, in the middle of a read. */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrations.js";
import { queueRequest } from "../src/db/requests.js";
import { addSource } from "../src/db/sources.js";
import { PostgresStore } from "../src/db/store.js";
import { DEFAULT_RETRIES } from "../src/jobs/queue.js";
import { Worker } from "../src/jobs/worker.js";
import { Keyring } from "../src/links.js";
import { calendar, planFor, stay } from "./support/contract.js";
import { freshDatabase } from "./support/db.js";

const WORKER = fileURLToPath(new URL("../dist/worker.js", import.meta.url));

/**
 * Loaded first in the worker process: every DNS lookup waits forever, so a
 * calendar read hangs at its first step and nothing goes out on the network.
 */
const HANG = `
  import dns from "node:dns";
  import { syncBuiltinESMExports } from "node:module";
  dns.promises.lookup = () => new Promise(() => {});
  syncBuiltinESMExports();
`;

const STAY = stay("held", "2031-05-01", "2031-05-05");

async function setup(metricsPort = 0) {
  const { pool, url } = await freshDatabase();
  await migrate(pool);
  const key = randomBytes(32);
  const keys = new Keyring(new Map([[1, key]]));
  await addSource(pool, keys, {
    id: "beach/airbnb",
    timeZone: "America/New_York",
    link: "https://calendar.example.com/feeds/beach-airbnb",
  });
  // Nights already held, and one waiting for a person to approve its release.
  const store = await PostgresStore.open(pool);
  const first = planFor(
    [],
    calendar(STAY, stay("gone", "2031-06-01", "2031-06-05")),
    "beach/airbnb",
  );
  await store.commit(first, (await store.load("beach/airbnb")).revision);
  const loaded = await store.load("beach/airbnb");
  await store.commit(planFor(loaded.blocks, calendar(STAY), "beach/airbnb"), loaded.revision);
  const before = (await store.load("beach/airbnb")).blocks;
  expect(before.filter((block) => block.pendingRelease)).toHaveLength(1);

  const child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(HANG)}`, WORKER],
    {
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: url,
        LINK_KEYS: `1:${key.toString("base64")}`,
        SHUTDOWN_TIMEOUT_MS: "300",
        METRICS_PORT: String(metricsPort),
      },
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const exited = once(child, "exit").then(([code, signal]) => ({ code, signal }));
  const running = async () =>
    (await pool.query("select status from sync_requests")).rows[0]?.status === "running";
  await expect.poll(running, { timeout: 10_000, interval: 50 }).toBe(true);
  return { pool, keys, store, child, exited, before, output: () => output };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

describe("the built worker", () => {
  it("answers its probes and serves its metrics while it works, and leaves the live count when stopped", async () => {
    const port = await freePort();
    const { pool, child, exited, output } = await setup(port);
    const ops = `http://127.0.0.1:${port}`;
    expect((await fetch(`${ops}/healthz`)).status).toBe(200);
    expect((await fetch(`${ops}/readyz`)).status).toBe(200);
    const text = await (await fetch(`${ops}/metrics`)).text();
    expect(text).toContain('rental_sync_build_info{component="worker"');
    expect(text).toContain('rental_sync_jobs_claimed_total{kind="sync"} 1');
    expect(text).toContain("rental_sync_jobs_running 1");
    const alive = "select count(*)::int as n from workers";
    expect((await pool.query(alive)).rows[0].n).toBe(1);

    child.kill("SIGTERM");
    expect((await exited).code).toBe(0);
    expect((await pool.query(alive)).rows[0].n).toBe(0);
    // Its log: JSON lines, each with the worker's ID, and nothing about the link.
    const lines = output()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.event)).toEqual(
      expect.arrayContaining(["worker-started", "job-given-back", "worker-stopped"]),
    );
    expect(new Set(lines.map((line) => line.worker)).size).toBe(1);
    expect(lines.every((line) => line.component === "worker")).toBe(true);
    expect(output()).not.toContain("calendar.example.com");
  });

  it("killed outright in the middle of a read, leaves every night held, and its job is taken again", async () => {
    const { pool, keys, store, child, exited, before } = await setup();
    child.kill("SIGKILL");
    expect((await exited).signal).toBe("SIGKILL");

    // Nothing changed, and the job still looks taken until its lease runs out.
    expect((await store.load("beach/airbnb")).blocks).toEqual(before);
    await pool.query("update sync_requests set lease_until = now() - interval '1 second'");

    // Another worker takes it back. Its calendar now says nothing at all:
    // still, no night opens without a person.
    const worker = new Worker({
      pool,
      keys,
      store,
      retries: { ...DEFAULT_RETRIES, firstDelayMs: 0 },
      inputFor: () => ({ read: async () => calendar() }),
    });
    expect(await worker.runOnce()).toBe(1);
    const { rows } = await pool.query("select status, tries, failures from sync_requests");
    expect(rows[0]).toMatchObject({ status: "done", tries: 2 });
    expect(rows[0].failures[0].code).toBe("lease-expired");
    const after = (await store.load("beach/airbnb")).blocks;
    expect(after.flatMap((block) => block.ranges)).toEqual(before.flatMap((block) => block.ranges));
  });

  it("stopped with SIGTERM in the middle of a read, gives the job back untouched and exits 0", async () => {
    const { pool, store, child, exited, before } = await setup();
    child.kill("SIGTERM");
    expect((await exited).code).toBe(0);
    const { rows } = await pool.query("select status, tries, failures from sync_requests");
    expect(rows).toEqual([{ status: "queued", tries: 0, failures: [] }]);
    expect(await store.recent("beach/airbnb", 10)).toEqual([]);
    expect((await store.load("beach/airbnb")).blocks).toEqual(before);
  });

  it("stopped with SIGTERM while a newer request waits, hands its job over to that one", async () => {
    const { pool, store, child, exited, before, output } = await setup();
    await queueRequest(pool, "beach/airbnb", null);
    child.kill("SIGTERM");
    expect((await exited).code).toBe(0);
    const { rows } = await pool.query(
      "select status, tries, failures from sync_requests order by created_at",
    );
    // A newer request was waiting, so the one it was reading hands over to it.
    expect(rows).toEqual([
      { status: "done", tries: 1, failures: [] },
      { status: "queued", tries: 0, failures: [] },
    ]);
    expect(
      (await pool.query("select outcome from sync_requests order by created_at")).rows[0],
    ).toEqual({ outcome: { replaced: true } });
    expect(await store.recent("beach/airbnb", 10)).toEqual([]);
    expect((await store.load("beach/airbnb")).blocks).toEqual(before);
    expect(output()).not.toContain("calendar.example.com");
  });
});
