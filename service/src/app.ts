/** The HTTP application, without listening, so tests can call it directly. */

import type { Writable } from "node:stream";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import Fastify, { type FastifyInstance, type FastifyServerOptions, LogController } from "fastify";
import { ApiError, registerProblems } from "./api/problems.js";
import { type ApiDeps, v1 } from "./api/routes.js";
import { errors, Health, Problem } from "./api/schemas.js";
import { assertSchemaCurrent, type Migration } from "./db/migrations.js";

export interface AppOptions {
  /** Without it, only `/healthz` is served. */
  readonly api?: ApiDeps & { readonly migrations: readonly Migration[] };
  readonly log?: { readonly level: string; readonly stream?: Writable };
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const logger: FastifyServerOptions["logger"] = options.log
    ? {
        level: options.log.level,
        ...(options.log.stream ? { stream: options.log.stream } : {}),
        // Fastify's own request log prints whole URLs and headers. The
        // `onResponse` hook below logs only what is safe.
        serializers: { req: () => ({}), res: () => ({}) },
      }
    : false;
  const app = Fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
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

  app.addHook("onResponse", async (request, reply) => {
    // The route's pattern, not the URL: no IDs or query strings in the log.
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions.url ?? "unknown",
        status: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      "request",
    );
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
        version: "0.1.0",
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
        try {
          await withTimeout(assertSchemaCurrent(api.pool, api.migrations), 2_000);
        } catch {
          throw new ApiError(503, "not-ready", "The database is not ready.");
        }
        return { status: "ok" as const };
      },
    );
    await app.register(async (scope) => v1(scope, api));
  }

  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());
  return app;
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

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
