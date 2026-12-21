/** A whole API on a fresh, migrated database, with its logs kept for checking. */

import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import type { Pool } from "pg";
import { afterEach } from "vitest";
import { hashToken, newToken, TokenVerifier } from "../../src/api/tokens.js";
import { buildApp } from "../../src/app.js";
import { migrate, readMigrations } from "../../src/db/migrations.js";
import { PostgresStore } from "../../src/db/store.js";
import { Keyring } from "../../src/links.js";
import type { Registry } from "../../src/observability/metrics.js";
import { freshDatabase } from "./db.js";
import { expectNothingSensitive } from "./exposure.js";

export const NOW = new Date("2027-06-01T12:00:00Z");
export const NY = "America/New_York";
/** Made up, on a reserved domain, shaped like a real feed link with a secret in it. */
export const LINK =
  "https://calendar.example.com/ical/7a6b5c4d3e2f/listing-5678.ics?s=pr1v4t3t0k3n";

// Closed after every test, not every file: the test files share one Postgres,
// and its connections run out if each test keeps a pool open until the end.
const open: { app: FastifyInstance; end(): Promise<void>; check(): void }[] = [];
afterEach(async () => {
  const done = open.splice(0);
  await Promise.all(
    done.map(async ({ app, end }) => {
      await app.close();
      await end().catch(() => {});
    }),
  );
  // Every test's logs, whatever the test was about.
  for (const api of done) api.check();
});

/**
 * What no log line may ever hold: the made-up links' distinctive parts, the
 * guest details the tests plant, and the tokens.
 */
const NEVER_LOGGED = [
  "calendar.example.com/ical",
  "7a6b5c4d3e2f",
  "pr1v4t3t0k3n",
  "jane.guest-4821",
  "Jane Guest",
];

export interface ApiOptions {
  /** Count requests and expose the database's state here. */
  readonly metrics?: Registry;
  /** Serve through this pool, such as one reached through a proxy the test can cut. */
  readonly pool?: (url: string) => Pool | Promise<Pool>;
  readonly now?: () => Date;
}

export async function startApi(options: ApiOptions = {}) {
  const database = await freshDatabase();
  await migrate(database.pool);
  const token = newToken();
  const other = newToken();
  const keys = new Keyring(new Map([[1, randomBytes(32)]]));
  const store = await PostgresStore.open(database.pool);
  let logs = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logs += chunk;
      done();
    },
  });
  const served = options.pool ? await options.pool(database.url) : database.pool;
  const app = await buildApp({
    api: {
      pool: served,
      keys,
      tokens: new TokenVerifier([hashToken(token), hashToken(other)]),
      store,
      migrations: readMigrations(),
      now: options.now ?? (() => NOW),
    },
    log: { level: "info", stream },
    ...(options.metrics ? { metrics: options.metrics } : {}),
  });
  open.push({
    app,
    check: () => expectNothingSensitive(logs, [...NEVER_LOGGED, token, other]),
    end: async () => {
      if (served !== database.pool) await served.end().catch(() => {});
      await database.pool.end();
    },
  });
  /** Everything the API sent back, kept for the exposure checks. */
  const sent: string[] = [];

  async function call(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    url: string,
    options: {
      body?: unknown;
      key?: string;
      as?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<LightMyRequestResponse> {
    const credential = options.as === undefined ? token : options.as;
    const request: InjectOptions = {
      method,
      url,
      headers: {
        ...(credential === null ? {} : { authorization: `Bearer ${credential}` }),
        ...(options.key === undefined ? {} : { "idempotency-key": options.key }),
        ...options.headers,
      },
      ...(options.body === undefined ? {} : { payload: options.body as string | object }),
    };
    const response = await app.inject(request);
    sent.push(JSON.stringify(response.headers), response.body);
    return response;
  }

  return { ...database, app, store, keys, token, other, call, sent, logs: () => logs };
}

export type Api = Awaited<ReturnType<typeof startApi>>;

export const newSource = (name = "airbnb", more: Record<string, unknown> = {}) => ({
  name,
  timeZone: NY,
  link: LINK.replace("listing-5678", `listing-${name}`),
  ...more,
});
