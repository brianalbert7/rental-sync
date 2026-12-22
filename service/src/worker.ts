/**
 * `npm run worker`: reads calendars that are due, and carries out what was
 * asked through the API. Run as many as needed, on any machines: they share
 * the work through the database and never take the same job.
 */

import { randomUUID } from "node:crypto";
import { loadWorkerConfig, withSecretFiles } from "./config.js";
import { createPool, databaseUrl } from "./db/pool.js";
import { PostgresStore } from "./db/store.js";
import { describeFailure } from "./errors.js";
import { calendarFor, labFromEnv } from "./feeds/lab.js";
import { Worker } from "./jobs/worker.js";
import { Keyring } from "./links.js";
import { createLogger } from "./observability/log.js";
import { newRegistry, workerMetrics } from "./observability/metrics.js";
import { close, listen, opsServer } from "./observability/ops.js";

const crash = (error: unknown) => {
  console.error(describeFailure(error));
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

try {
  const env = withSecretFiles(process.env);
  const config = loadWorkerConfig(env);
  const keys = Keyring.fromEnv(env.LINK_KEYS);
  // Off unless LAB_CALENDAR_HOST is set: for the Docker Compose lab only.
  const lab = labFromEnv(env);
  const read = calendarFor(lab);
  const pool = createPool(databaseUrl(env), { max: config.concurrency + 2 });
  const store = await PostgresStore.open(pool).catch(async (error) => {
    await pool.end();
    throw error;
  });
  const registry = newRegistry("worker");
  const id = randomUUID();
  // The same shape as the API's lines, with the worker's ID on each.
  const log = createLogger({ level: config.logLevel, component: "worker", base: { worker: id } });
  const worker = new Worker({
    id,
    pool,
    keys,
    store,
    concurrency: config.concurrency,
    log,
    metrics: workerMetrics(registry),
    inputFor: (_source, link, signal) => read(link, signal),
  });
  if (lab) {
    log.warn(
      { event: "lab-calendars", host: lab.host },
      "lab mode: calendars on this one host are read with the lab's own CA",
    );
  }
  const ops = opsServer({
    live: () => worker.health().live,
    ready: () => worker.health().ready,
    registry,
  });
  if (config.metrics.port > 0) {
    await listen(ops, config.metrics.host, config.metrics.port).catch(async (error) => {
      await pool.end();
      throw error;
    });
  }
  worker.start();

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    worker
      .stop(config.shutdownMs)
      .then(() => close(ops))
      .then(() => pool.end())
      .then(
        () => process.exit(0),
        () => process.exit(1),
      );
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (error) {
  console.error(describeFailure(error));
  process.exitCode = 1;
}
