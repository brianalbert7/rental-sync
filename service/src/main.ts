/**
 * The process's entry point. Kept apart from `server.ts` so that importing the
 * server never starts one, and starting needs no check of how it was called.
 */

import { TokenVerifier } from "./api/tokens.js";
import { buildApp, isReady, readiness } from "./app.js";
import { loadConfig, withSecretFiles } from "./config.js";
import { readMigrations } from "./db/migrations.js";
import { createPool, databaseUrl } from "./db/pool.js";
import { PostgresStore } from "./db/store.js";
import { describeFailure } from "./errors.js";
import { Keyring } from "./links.js";
import { newRegistry } from "./observability/metrics.js";
import { close, listen, opsServer } from "./observability/ops.js";
import { serve } from "./server.js";

// Node's own report of an uncaught error prints its message and stack.
const crash = (error: unknown) => {
  console.error(describeFailure(error));
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

try {
  const env = withSecretFiles(process.env);
  const config = loadConfig(env);
  // Every setting is checked before anything connects.
  const keys = Keyring.fromEnv(env.LINK_KEYS);
  const tokens = TokenVerifier.fromEnv(env.API_TOKEN_HASHES);
  const url = databaseUrl(env);
  const migrations = readMigrations();
  const pool = createPool(url);
  // Refuses a database that is not migrated, or is from a newer release.
  const store = await PostgresStore.open(pool).catch(async (error) => {
    await pool.end();
    throw error;
  });
  const registry = newRegistry("api");
  let ready = () => isReady(pool, migrations);
  const ops = opsServer({ live: () => true, ready: () => ready(), registry });
  await serve(config, {
    build: async () => {
      const app = await buildApp({
        api: { pool, keys, tokens, store, migrations },
        log: { level: config.logLevel },
        metrics: registry,
      });
      ready = readiness(app, pool, migrations);
      app.addHook("onClose", async () => {
        await close(ops);
        await pool.end();
      });
      if (config.metrics.port > 0) {
        await listen(ops, config.metrics.host, config.metrics.port).catch(async (error) => {
          await app.close();
          throw error;
        });
      }
      return app;
    },
  });
} catch (error) {
  console.error(describeFailure(error));
  process.exitCode = 1;
}
