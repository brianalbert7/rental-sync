/**
 * `npm run worker`: reads calendars that are due, and carries out what was
 * asked through the API. Run as many as needed, on any machines: they share
 * the work through the database and never take the same job.
 */

import { loadWorkerConfig } from "./config.js";
import { createPool, databaseUrl } from "./db/pool.js";
import { PostgresStore } from "./db/store.js";
import { describeFailure } from "./errors.js";
import { Worker } from "./jobs/worker.js";
import { Keyring } from "./links.js";

const crash = (error: unknown) => {
  console.error(describeFailure(error));
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: 100 };

try {
  const config = loadWorkerConfig(process.env);
  const keys = Keyring.fromEnv(process.env.LINK_KEYS);
  const pool = createPool(databaseUrl(process.env), { max: config.concurrency + 2 });
  const store = await PostgresStore.open(pool).catch(async (error) => {
    await pool.end();
    throw error;
  });
  const quiet = LEVELS[config.logLevel] > LEVELS.info;
  const worker = new Worker({
    pool,
    keys,
    store,
    concurrency: config.concurrency,
    // The same shape as the API's log lines: JSON, one per event.
    log: (event) => {
      if (quiet && !String(event.event).endsWith("error") && event.event !== "job-failed") return;
      process.stdout.write(
        `${JSON.stringify({ time: Date.now(), worker: worker.id, ...event })}\n`,
      );
    },
  });
  worker.start();
  console.log(`Worker ${worker.id} started.`);

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    worker
      .stop(config.shutdownMs)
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
