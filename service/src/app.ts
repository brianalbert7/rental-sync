/** The HTTP application, without listening, so tests can call it directly. */

import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, LogController } from "fastify";
import type { Pool } from "pg";
import { serveCalendars } from "./api/calendars.js";
import { ApiError, registerProblems } from "./api/problems.js";
import { type ApiDeps, v1 } from "./api/routes.js";
import { errors, Health, Problem } from "./api/schemas.js";
import { assertSchemaCurrent, type Migration } from "./db/migrations.js";
import { bounded, withTimeout } from "./observability/bounded.js";
import { createLogger, requestIdFrom, silentLogger, VERSION } from "./observability/log.js";
import { httpMetrics, type Registry } from "./observability/metrics.js";
import { readState, stateGauges } from "./observability/state.js";

export interface AppOptions {
  /** Without it, only `/healthz` is served. */
  readonly api?: ApiDeps & { readonly migrations: readonly Migration[] };
  readonly log?: { readonly level: string; readonly stream?: Writable };
  /** Where to count requests, and the database's state. Served on the operations port. */
  readonly metrics?: Registry;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const loggerInstance = options.log
    ? createLogger({
        level: options.log.level,
        component: "api",
        ...(options.log.stream ? { stream: options.log.stream } : {}),
      })
    : silentLogger;
  const app = Fastify({
    // pino's own type is wider than the one Fastify names; it is the same logger.
    loggerInstance: loggerInstance as FastifyBaseLogger,
    // Fastify's own request log prints whole URLs and headers. The
    // `onResponse` hook below logs only what is safe.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "request" }),
    // The caller's own request ID, if it is safe to log, else a new one. The
    // worker logs it with every line about a job the request queued.
    requestIdHeader: false,
    genReqId: (request) => requestIdFrom(request.headers["x-request-id"], randomUUID),
    // While closing, new requests get 503, so a load balancer moves on.
    return503OnClosing: true,
    // Bodies are small: a source is a few hundred bytes.
    bodyLimit: 16 * 1024,
  });

  // Two validators. Query strings and paths arrive as text, so "50" must count
  // as the number 50 there. A JSON body has real types, and turning `null`
  // into `false` or `123` into "123" would accept a request that is wrong.
  const validators = { body: validator(false), other: validator("array") };
  app.setValidatorCompiler(({ schema, httpPart }) =>
    (httpPart === "body" ? validators.body : validators.other).compile(schema),
  );

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  const http = options.metrics ? httpMetrics(options.metrics) : null;
  app.addHook("onResponse", async (request, reply) => {
    // The route's pattern, not the URL: no IDs or query strings in the log,
    // and one series per route in the metrics, not one per URL ever asked for.
    const route = request.routeOptions.url ?? "unmatched";
    const status = reply.statusCode;
    request.log[status >= 500 ? "error" : "info"](
      {
        event: "request",
        method: request.method,
        route,
        status,
        ms: Math.round(reply.elapsedTime),
      },
      "request",
    );
    http?.requests.inc({ method: request.method, route, status: String(status) });
    http?.duration.observe({ method: request.method, route }, reply.elapsedTime / 1000);
  });

  registerProblems(app);
  // JSON only. Fastify reads text/plain too by default; a link sent as plain
  // text should be refused as such, not reach validation.
  app.removeContentTypeParser("text/plain");
  // Every error has this shape: named once in the OpenAPI document.
  app.addSchema(Problem);

  await app.register(swagger, {
    // Shared schemas under their own names, not def-0.
    refResolver: {
      buildLocalReference: (json, _base, _fragment, i) => String(json.$id ?? `def-${i}`),
    },
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Rental Sync service",
        version: VERSION,
        description:
          "A reference service for the Rental Sync library, for synthetic calendars only. It never promises real-time sync, or that double bookings cannot happen: sites refresh their calendars on their own schedule.",
      },
      components: {
        securitySchemes: {
          token: { type: "http", scheme: "bearer", description: "A token from `npm run token`." },
        },
      },
      security: [{ token: [] }],
      tags: [
        { name: "sources", description: "Calendars to read. Links are write-only." },
        { name: "blocks", description: "Nights held by a source." },
        { name: "releases", description: "Nights a source no longer claims, and their approval." },
        { name: "sync", description: "Asking for a calendar to be read now." },
        { name: "history", description: "What each read found." },
        { name: "properties", description: "Availability and conflicts across sources." },
        {
          name: "calendars",
          description:
            "Calendars this service publishes for booking sites to import: dates only, one for each site, behind a secret link.",
        },
        { name: "health", description: "For a platform's probes. No token needed." },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  // Liveness: the process answers. It checks nothing else, so a platform does
  // not restart every process at once when the database is slow.
  app.get(
    "/healthz",
    {
      schema: {
        tags: ["health"],
        summary: "Liveness: the process answers",
        security: [],
        response: { 200: Health },
      },
    },
    async () => ({ status: "ok" as const }),
  );

  const api = options.api;
  if (api) {
    // Readiness: the database answers and has exactly this release's tables.
    app.get(
      "/readyz",
      {
        schema: {
          tags: ["health"],
          summary: "Readiness: the database answers and is migrated",
          security: [],
          response: { 200: Health, ...errors(503) },
        },
      },
      async () => {
        if (!(await isReady(api.pool, api.migrations))) {
          throw new ApiError(503, "not-ready", "The database is not ready.");
        }
        return { status: "ok" as const };
      },
    );
    await app.register(async (scope) => v1(scope, api));
    // Its own scope: no API token, since booking sites cannot send one.
    await app.register(async (scope) =>
      serveCalendars(scope, { pool: api.pool, ...(api.now ? { now: api.now } : {}) }),
    );
    if (options.metrics) {
      const now = api.now ?? (() => new Date());
      // At most one reading at a time, and an answer within 2 s even if the
      // network to the database stalls: a scrape must not hang.
      stateGauges(
        options.metrics,
        bounded(() => readState(api.pool, now()), 2_000),
      );
    }
  }

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
  return app;
}

/**
 * Readiness for the operations port, which Fastify does not close with the
 * app: false from the moment the app starts to close, as its own port's 503s
 * say, so a platform stops sending traffic while requests drain.
 */
export function readiness(
  app: FastifyInstance,
  pool: Pool,
  migrations: readonly Migration[],
): () => Promise<boolean> {
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
  });
  return async () => !closing && (await isReady(pool, migrations));
}

/** Readiness: the database answers within 2 s, and has exactly this release's tables. */
export async function isReady(pool: Pool, migrations: readonly Migration[]): Promise<boolean> {
  try {
    await withTimeout(assertSchemaCurrent(pool, migrations), 2_000);
    return true;
  } catch {
    return false;
  }
}

function validator(coerceTypes: false | "array") {
  const ajv = new Ajv({
    coerceTypes,
    // Refuse unknown fields instead of quietly dropping them: a typo in a
    // field name should be an error, not a change that did not happen.
    removeAdditional: false,
    // Every problem at once, so a client can fix them together.
    allErrors: true,
    useDefaults: true,
    // Documentation keywords such as `examples` are allowed.
    strict: false,
  });
  addFormats.default(ajv);
  return ajv;
}
