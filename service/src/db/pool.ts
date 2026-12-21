/** Connections to Postgres. The URL holds a password: it is never printed. */

import pg from "pg";
import { ConfigError } from "../config.js";

type Env = Readonly<Record<string, string | undefined>>;

/** `DATABASE_URL`, checked only for its shape. Errors never quote it. */
export function databaseUrl(env: Env): string {
  const value = env.DATABASE_URL;
  if (!value) throw new ConfigError("DATABASE_URL is required.");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("DATABASE_URL is not a URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError("DATABASE_URL must start with postgres://.");
  }
  return value;
}

export interface PoolOptions {
  readonly max?: number;
  /**
   * Milliseconds, or 0 for none. Default 30 s: a query that hangs must not hold
   * a sync, or a shutdown, for ever. `migrate` uses 0, because it waits for
   * another runner and may build an index.
   */
  readonly statementTimeoutMs?: number;
}

export function createPool(url: string, options: PoolOptions = {}): pg.Pool {
  const { max = 10, statementTimeoutMs = 30_000 } = options;
  const pool = new pg.Pool({
    connectionString: url,
    max,
    statement_timeout: statementTimeoutMs,
    connectionTimeoutMillis: 10_000,
    application_name: "rental-sync-service",
  });
  // An idle connection that breaks emits an error on the pool. Without a
  // listener that would end the process; the next query reconnects instead.
  pool.on("error", () => {});
  // So does one that breaks while it is checked out, in a transaction between
  // two queries: it emits on itself, and with no listener the process would
  // exit on a database blip. The query that follows fails, and the pool
  // throws the connection away when it is given back.
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });
  return pool;
}
