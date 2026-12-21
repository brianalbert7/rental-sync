/** A fresh, empty database for each test that asks for one. */

import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, inject } from "vitest";
import { createPool } from "../../src/db/pool.js";

const created: { pools: pg.Pool[]; name: string }[] = [];

function adminUrl(): string {
  return inject("databaseUrl");
}

async function admin<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Creates an empty database. `pool()` gives another pool on it, for a second process. */
export async function freshDatabase() {
  const name = `test_${randomBytes(6).toString("hex")}`;
  await admin((client) => client.query(`create database ${name}`));
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const entry = { pools: [] as pg.Pool[], name };
  created.push(entry);
  const pool = (max = 10, statementTimeoutMs?: number) => {
    const made = createPool(url.href, {
      max,
      ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
    });
    entry.pools.push(made);
    return made;
  };
  return { pool: pool(), newPool: pool, url: url.href };
}

afterAll(async () => {
  for (const { pools, name } of created.splice(0)) {
    await Promise.all(pools.map((pool) => pool.end().catch(() => {})));
    await admin((client) => client.query(`drop database if exists ${name} with (force)`));
  }
});
