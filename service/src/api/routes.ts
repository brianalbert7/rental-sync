/**
 * The `/v1` API. Every route needs a token. Handlers only connect: they check
 * the request, call the library or the database, and shape the answer. No
 * calendar is read here; reading is the worker's job (milestone 3).
 */

import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  dayAt,
  type ExternalBlock,
  type Freshness,
  freshness,
  type Occupancy,
  occupancyOf,
  reportConflicts,
  type SourceState,
  toCalendarDate,
  unavailableRanges,
} from "rental-sync";
import { listAttempts, propertySnapshot } from "../db/attempts.js";
import { inTransaction, type Queryable } from "../db/queryable.js";
import { getRequest, listRequests, QueueBusy, queueRequest } from "../db/requests.js";
import {
  addSource,
  changeSource,
  getSource,
  listSources,
  type Source,
  SourceRefused,
} from "../db/sources.js";
import { type PostgresStore, readBlocks } from "../db/store.js";
import type { Keyring } from "../links.js";
import { bounded } from "../observability/bounded.js";
import { codeOf } from "../observability/log.js";
import { readState, staleAfterMs } from "../observability/state.js";
import { manageCalendars } from "./calendars.js";
import { idempotent, type Replayable } from "./idempotency.js";
import { blockId, releaseId } from "./ids.js";
import { ApiError, notFound } from "./problems.js";
import * as S from "./schemas.js";
import type { TokenVerifier } from "./tokens.js";

export interface ApiDeps {
  readonly pool: Pool;
  readonly keys: Keyring;
  readonly tokens: TokenVerifier;
  readonly store: PostgresStore;
  /** Default: the system clock. */
  readonly now?: () => Date;
}

declare module "fastify" {
  interface FastifyRequest {
    /** The hash of the caller's token, once authenticated. */
    credential: string;
  }
}

export async function v1(app: FastifyInstance, deps: ApiDeps) {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const { pool, keys, tokens, store } = deps;
  const now = deps.now ?? (() => new Date());
  const fingerprintKey = keys.derive("idempotency-fingerprint");
  // Within 2 s however the database fails, as for the metrics.
  const status = bounded(() => readState(pool, now()), 2_000);

  const queue = async (
    db: Queryable,
    sourceId: string,
    releaseId: string | null,
    request: FastifyRequest,
  ) => {
    const queued = await queueRequest(db, sourceId, releaseId, request.id).catch(
      (error: unknown) => {
        if (error instanceof QueueBusy) {
          throw new ApiError(409, "queue-busy", "The source is being read right now. Try again.");
        }
        throw error;
      },
    );
    // The job keeps the ID of the request that created it. A request that
    // joined a waiting job is tied to it here, by the job's ID.
    request.log.info(
      { event: "job-queued", job: queued.request.id, source: sourceId, created: queued.created },
      queued.created ? "job queued" : "joined a waiting job",
    );
    return queued;
  };

  api.decorateRequest("credential", "");
  api.addHook("onRequest", async (request, reply) => {
    const credential = tokens.verify(request.headers.authorization);
    if (!credential) {
      reply.header("www-authenticate", 'Bearer realm="rental-sync"');
      throw new ApiError(401, "unauthorized", "A valid API token is needed.");
    }
    request.credential = credential;
  });

  const send = (reply: FastifyReply, answer: Replayable) => {
    for (const [name, value] of Object.entries(answer.headers ?? {})) reply.header(name, value);
    if (answer.replayed) reply.header("idempotent-replayed", "true");
    reply.status(answer.status);
    return answer.status === 204 ? reply.send() : reply.send(answer.body);
  };

  const sourceOf = (source: Source) => ({
    ...source,
    name: source.id.slice(source.propertyId.length + 1),
  });

  /**
   * Inside a transaction, pass its connection: asking the pool for a second
   * one while holding the first deadlocks once every connection is held.
   */
  async function existing(propertyId: string, name: string, db?: Queryable): Promise<Source> {
    // In a transaction, the row stays locked to its end: the source cannot be
    // removed while a request for it is queued.
    const source = await getSource(db ?? pool, `${propertyId}/${name}`, { lock: db !== undefined });
    if (!source) throw notFound("Source");
    return source;
  }

  const refused = (error: unknown): never => {
    if (error instanceof SourceRefused) {
      const status = error.code === "source-exists" ? 409 : 400;
      throw new ApiError(status, error.code, error.message);
    }
    throw error;
  };

  // ——— Sources ———

  api.get(
    "/v1/sources",
    {
      schema: {
        tags: ["sources"],
        summary: "List calendar sources",
        querystring: S.SourceQuery,
        response: { 200: S.SourceList, ...S.errors(400, 401) },
      },
    },
    async (request) => {
      const { limit = 50, cursor, propertyId, enabled } = request.query;
      const after = cursor === undefined ? undefined : decodeCursor<string>(cursor, "string");
      const rows = await listSources(pool, {
        limit,
        ...(propertyId === undefined ? {} : { propertyId }),
        ...(enabled === undefined ? {} : { enabled }),
        ...(after === undefined ? {} : { after }),
      });
      const page = rows.slice(0, limit);
      return {
        items: page.map(sourceOf),
        nextCursor: rows.length > limit ? encodeCursor(page.at(-1)?.id) : null,
      };
    },
  );

  api.post(
    "/v1/properties/:propertyId/sources",
    {
      schema: {
        tags: ["sources"],
        summary: "Add a calendar source",
        description:
          "The link is checked (https, a public host name) and stored encrypted. It is never returned. Send `Idempotency-Key` to retry safely.",
        headers: S.IdempotencyHeaders,
        params: S.PropertyParams,
        body: S.NewSource,
        response: { 201: S.Source, ...S.errors(400, 401, 409, 422) },
      },
    },
    async (request, reply) => {
      const { propertyId } = request.params;
      const answer = await idempotent(
        pool,
        request,
        request.credential,
        fingerprintKey,
        async (db) => {
          const source = await addSource(db, keys, {
            id: `${propertyId}/${request.body.name}`,
            timeZone: request.body.timeZone,
            link: request.body.link,
            ...(request.body.everyMinutes === undefined
              ? {}
              : { everyMinutes: request.body.everyMinutes }),
            ...(request.body.enabled === undefined ? {} : { enabled: request.body.enabled }),
            ...(request.body.copiesImports === undefined
              ? {}
              : { copiesImports: request.body.copiesImports }),
          }).catch(refused);
          return {
            status: 201,
            body: sourceOf(source),
            headers: { location: `/v1/properties/${propertyId}/sources/${request.body.name}` },
          };
        },
      );
      return send(reply, answer);
    },
  );

  api.get(
    "/v1/properties/:propertyId/sources/:name",
    {
      schema: {
        tags: ["sources"],
        summary: "A source and how far it can be trusted now",
        params: S.SourceParams,
        response: { 200: S.SourceDetail, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const source = await existing(request.params.propertyId, request.params.name);
      const [state, { blocks }] = await Promise.all([
        store.state(source.id),
        store.load(source.id),
      ]);
      return {
        source: sourceOf(source),
        status: {
          freshness: freshnessOf(state, source.everyMinutes),
          lastAttemptAt: state?.lastAttemptAt ?? null,
          lastCompleteAt: state?.lastCompleteAt ?? null,
          nextAttemptAt: state?.nextAttemptAt ?? null,
          consecutiveFailures: state?.consecutiveFailures ?? 0,
          blocks: blocks.length,
          awaitingApproval: blocks.filter((block) => block.pendingRelease).length,
        },
      };

      function freshnessOf(state: SourceState | null, everyMinutes: number): Freshness {
        return freshness(state, now(), staleAfterMs(everyMinutes));
      }
    },
  );

  api.patch(
    "/v1/properties/:propertyId/sources/:name",
    {
      schema: {
        tags: ["sources"],
        summary: "Change a source",
        description: "A new `link` replaces the old one, encrypted with the current key.",
        headers: S.IdempotencyHeaders,
        params: S.SourceParams,
        body: S.SourceChange,
        response: { 200: S.Source, ...S.errors(400, 401, 404, 422) },
      },
    },
    async (request, reply) => {
      const id = `${request.params.propertyId}/${request.params.name}`;
      const answer = await idempotent(
        pool,
        request,
        request.credential,
        fingerprintKey,
        async (db) => {
          const source = await changeSource(db, keys, id, request.body).catch(refused);
          if (!source) throw notFound("Source");
          return { status: 200, body: sourceOf(source) };
        },
      );
      return send(reply, answer);
    },
  );

  api.delete(
    "/v1/properties/:propertyId/sources/:name",
    {
      schema: {
        tags: ["sources"],
        summary: "Remove a source",
        description:
          "Only a disabled source that holds no nights: its blocks keep nights closed, and removing it must not open them.",
        headers: S.IdempotencyHeaders,
        params: S.SourceParams,
        response: { 204: { type: "null" }, ...S.errors(400, 401, 404, 409, 422) },
      },
    },
    async (request, reply) => {
      const id = `${request.params.propertyId}/${request.params.name}`;
      const answer = await idempotent(
        pool,
        request,
        request.credential,
        fingerprintKey,
        async (db) => {
          const { rows } = await db.query<{ enabled: boolean }>(
            "select enabled from sources where id = $1 for update",
            [id],
          );
          if (!rows[0]) throw notFound("Source");
          if (rows[0].enabled) {
            throw new ApiError(409, "source-enabled", "Disable the source before removing it.");
          }
          const publishing = await db.query(
            "select 1 from outbound_calendars where destination = $1 and revoked_at is null",
            [id],
          );
          if (publishing.rowCount) {
            throw new ApiError(
              409,
              "source-has-calendar",
              "A published calendar is for this source's site.",
              "Stop the calendar first, so the site is not left with a link that silently changed.",
            );
          }
          const held = await db.query("select 1 from blocks where source_id = $1 limit 1", [id]);
          if (held.rowCount) {
            throw new ApiError(
              409,
              "source-holds-nights",
              "This source still holds nights.",
              "They stay closed until each release is approved.",
            );
          }
          // Its history and state too: a new source of the same name must start
          // as never read, not inherit the old calendar's freshness.
          await db.query("delete from attempts where source_id = $1", [id]);
          await db.query("delete from sync_sources where source_id = $1", [id]);
          await db.query("delete from sources where id = $1", [id]);
          return { status: 204, body: null };
        },
      );
      return send(reply, answer);
    },
  );

  // ——— Blocks and releases ———

  api.get(
    "/v1/properties/:propertyId/sources/:name/blocks",
    {
      schema: {
        tags: ["blocks"],
        summary: "The nights this source holds",
        params: S.SourceParams,
        response: { 200: S.BlockList, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const source = await existing(request.params.propertyId, request.params.name);
      const { blocks } = await store.load(source.id);
      return {
        items: blocks.map((block) => ({
          id: blockId(source.id, block.key),
          nights: block.ranges.map(rangeOf),
          waitingForRelease: block.pendingRelease !== null,
          suspectedCopy: block.echo !== null,
        })),
      };
    },
  );

  api.get(
    "/v1/properties/:propertyId/sources/:name/releases",
    {
      schema: {
        tags: ["releases"],
        summary: "Nights this source no longer claims, waiting for a person",
        description: "They stay closed until a release is approved.",
        params: S.SourceParams,
        response: { 200: S.ReleaseList, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const source = await existing(request.params.propertyId, request.params.name);
      const { blocks } = await store.load(source.id);
      return { items: releasesOf(source.id, blocks) };
    },
  );

  api.post(
    "/v1/properties/:propertyId/sources/:name/releases/:releaseId/approvals",
    {
      schema: {
        tags: ["releases"],
        summary: "Approve one release of exact nights",
        description:
          "Queues a sync that reads the calendar again and opens these nights only if they still match exactly. If anything changed, nothing opens.",
        headers: S.IdempotencyHeaders,
        params: S.ReleaseParams,
        response: { 202: S.SyncRequest, ...S.errors(400, 401, 404, 409, 422) },
      },
    },
    async (request, reply) => {
      // All inside, so a retry with the same Idempotency-Key replays the first
      // answer even if the release has gone since.
      const answer = await idempotent(
        pool,
        request,
        request.credential,
        fingerprintKey,
        async (db) => {
          const source = await existing(request.params.propertyId, request.params.name, db);
          if (!source.enabled) throw disabled();
          const { blocks } = await readBlocks(db, source.id);
          const wanted = request.params.releaseId;
          if (!releasesOf(source.id, blocks).some((release) => release.id === wanted)) {
            throw new ApiError(
              404,
              "release-not-found",
              "No such release waits now.",
              "It may have changed since it was listed. List the releases again.",
            );
          }
          return queued(await queue(db, source.id, wanted, request));
        },
      );
      return send(reply, answer);
    },
  );

  // ——— Sync requests ———

  api.post(
    "/v1/properties/:propertyId/sources/:name/sync-requests",
    {
      schema: {
        tags: ["sync"],
        summary: "Ask for the calendar to be read now",
        description:
          "Returns 202 with the request. While one waits, asking again returns the same one, so the calendar is read once.",
        headers: S.IdempotencyHeaders,
        params: S.SourceParams,
        response: { 202: S.SyncRequest, ...S.errors(400, 401, 404, 409, 422) },
      },
    },
    async (request, reply) => {
      const answer = await idempotent(
        pool,
        request,
        request.credential,
        fingerprintKey,
        async (db) => {
          const source = await existing(request.params.propertyId, request.params.name, db);
          if (!source.enabled) throw disabled();
          return queued(await queue(db, source.id, null, request));
        },
      );
      return send(reply, answer);
    },
  );

  api.get(
    "/v1/properties/:propertyId/sources/:name/sync-requests",
    {
      schema: {
        tags: ["sync"],
        summary: "This source's sync requests, newest first",
        params: S.SourceParams,
        querystring: S.RequestQuery,
        response: { 200: S.SyncRequestList, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const source = await existing(request.params.propertyId, request.params.name);
      const { limit = 50, status, cursor } = request.query;
      const before =
        cursor === undefined
          ? undefined
          : decodeCursor<{ position: string; id: string }>(cursor, "object");
      const rows = await listRequests(pool, source.id, {
        limit,
        ...(status === undefined ? {} : { status }),
        ...(before === undefined ? {} : { before }),
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(({ position: _, ...request }) => request),
        nextCursor:
          rows.length > limit && last
            ? encodeCursor({ position: last.position, id: last.id })
            : null,
      };
    },
  );

  api.get(
    "/v1/sync-requests/:id",
    {
      schema: {
        tags: ["sync"],
        summary: "One sync request",
        params: S.RequestParams,
        response: { 200: S.SyncRequest, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const found = await getRequest(pool, request.params.id);
      if (!found) throw notFound("Sync request");
      return found;
    },
  );

  // ——— History ———

  api.get(
    "/v1/properties/:propertyId/sources/:name/attempts",
    {
      schema: {
        tags: ["history"],
        summary: "Sync history, newest first",
        params: S.SourceParams,
        querystring: S.AttemptQuery,
        response: { 200: S.AttemptList, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const source = await existing(request.params.propertyId, request.params.name);
      const { limit = 50, result, cursor } = request.query;
      const before = cursor === undefined ? undefined : decodeCursor<string>(cursor, "string");
      if (before !== undefined && !/^\d{1,18}$/.test(before)) throw badCursor();
      const rows = await listAttempts(pool, source.id, {
        limit,
        ...(result === undefined ? {} : { result }),
        ...(before === undefined ? {} : { before }),
      });
      const page = rows.slice(0, limit);
      return {
        items: page.map(({ id, attempt }) => ({
          id,
          startedAt: attempt.startedAt,
          finishedAt: attempt.finishedAt,
          result: attempt.result,
          failure: attempt.failure && {
            code: attempt.failure.code,
            retryable: attempt.failure.retryable,
            ...(attempt.failure.httpStatus === undefined
              ? {}
              : { httpStatus: attempt.failure.httpStatus }),
          },
          issues: [...attempt.issues],
          changes: attempt.changes,
          awaitingApproval: attempt.awaitingApproval,
          nextAttemptAt: attempt.nextAttemptAt,
        })),
        nextCursor: rows.length > limit ? encodeCursor(page.at(-1)?.id) : null,
      };
    },
  );

  // ——— Properties ———

  /** The property's sources, blocks and states, all from one snapshot. */
  async function occupanciesOf(propertyId: string) {
    const { known, blocks, states } = await inTransaction(
      pool,
      async (db) => ({
        known: await listSources(db, { propertyId }),
        ...(await propertySnapshot(db, propertyId)),
      }),
      "begin isolation level repeatable read read only",
    );
    // Blocks of a source that no longer exists still close nights.
    const ids = [...new Set([...known.map((s) => s.id), ...blocks.map((b) => b.sourceId)])].sort();
    const loaded = ids.map((id) => ({
      id,
      source: known.find((s) => s.id === id),
      state: states.get(id) ?? null,
    }));
    const occupancies: Occupancy[] = blocks.map((block) => occupancyOf(block, propertyId));
    return { known, loaded, occupancies };
  }

  api.get(
    "/v1/status",
    {
      schema: {
        tags: ["health"],
        summary: "The service at a glance, for an operator",
        description:
          "Live workers, the queue, and sources by freshness, read from the database: the same numbers as the gauges on the operations port's `/metrics`.",
        response: { 200: S.Status, ...S.errors(401, 503) },
      },
    },
    async (request) => {
      const state = await status().catch((error: unknown) => {
        // Logged, so a bug in the query is not mistaken for the database being away.
        request.log.warn({ err: error, code: codeOf(error) }, "status reading failed");
        throw new ApiError(503, "not-ready", "The database is not ready.");
      });
      const enabled = state.sources.filter((s) => s.enabled);
      const by = (freshness: string) => enabled.filter((s) => s.freshness === freshness).length;
      return {
        workersAlive: state.workersAlive,
        jobs: state.jobs,
        sources: {
          current: by("current"),
          incomplete: by("incomplete"),
          stale: by("stale"),
          "never-read": by("never-read"),
          disabled: state.sources.length - enabled.length,
        },
        nightsHeld: state.sources.reduce((sum, s) => sum + s.nightsHeld, 0),
        releasesWaiting: state.sources.reduce((sum, s) => sum + s.releasesWaiting, 0),
      };
    },
  );

  api.get(
    "/v1/properties/:propertyId/availability",
    {
      schema: {
        tags: ["properties"],
        summary: "Nights that some calendar holds",
        description:
          "Every source's blocks together, waiting releases included. Check `allCurrent`: nights not listed are free only as far as these calendars know.",
        params: S.PropertyParams,
        querystring: S.AvailabilityQuery,
        response: { 200: S.Availability, ...S.errors(400, 401) },
      },
    },
    async (request) => {
      const { propertyId } = request.params;
      const { from, to } = window(request.query.from, request.query.to);
      const { loaded, occupancies } = await occupanciesOf(propertyId);
      const sources = loaded.map(({ id, source, state }) => ({
        id,
        freshness: freshness(state, now(), staleAfterMs(source?.everyMinutes ?? 60)),
      }));
      return {
        propertyId,
        from,
        to,
        unavailable: unavailableRanges(occupancies, propertyId)
          // Dates as YYYY-MM-DD compare as text, the way they sort.
          .map((range) => ({ start: later(range.start, from), end: earlier(range.end, to) }))
          .filter((range) => range.start < range.end)
          .map(rangeOf),
        sources,
        allCurrent: sources.length > 0 && sources.every((s) => s.freshness === "current"),
      };
    },
  );

  api.get(
    "/v1/properties/:propertyId/conflicts",
    {
      schema: {
        tags: ["properties"],
        summary: "Nights held by two calendars at once, from today",
        params: S.PropertyParams,
        response: { 200: S.ConflictList, ...S.errors(400, 401) },
      },
    },
    async (request) => {
      const { propertyId } = request.params;
      const { known, occupancies } = await occupanciesOf(propertyId);
      // The earliest "today" of the property's time zones, so no night is left out.
      const today =
        [...new Set(known.map((s) => s.timeZone))].map((zone) => dayAt(now(), zone)).sort()[0] ??
        dayAt(now(), "UTC");
      const side = (occupancy: Occupancy) => {
        const [sourceId, key] = JSON.parse(occupancy.id) as [string, string];
        return { sourceId, blockId: blockId(sourceId, key) };
      };
      return {
        items: reportConflicts(occupancies, {
          today,
          nameOf: (sourceId) => sourceId ?? "your own calendar",
        }).map((conflict) => ({
          nights: conflict.nights.map(rangeOf),
          a: side(conflict.a),
          b: side(conflict.b),
          sameNights: conflict.sameNights,
          likelyCopy: conflict.likelyCopy,
          text: conflict.text,
        })),
      };
    },
  );

  // ——— Outbound calendars ———

  await manageCalendars(app, pool);
}

// ——— Helpers ———

const later = (a: string, b: string) => [a, b].sort()[1] as string;
const earlier = (a: string, b: string) => [a, b].sort()[0] as string;

const rangeOf = (range: { start: string; end: string }) => ({
  start: String(range.start),
  end: String(range.end),
});

function releasesOf(sourceId: string, blocks: readonly ExternalBlock[]) {
  return blocks.flatMap((block) =>
    block.pendingRelease
      ? [
          {
            id: releaseId(sourceId, block.key, block.pendingRelease),
            blockId: blockId(sourceId, block.key),
            reason: block.pendingRelease.reason,
            since: block.pendingRelease.since,
            nights: block.pendingRelease.ranges.map(rangeOf),
            wholeFeedVanished: block.pendingRelease.wholeFeedVanished,
          },
        ]
      : [],
  );
}

const queued = ({ request }: { request: { sourceId: string; id: string } & object }) => ({
  status: 202,
  body: request,
  headers: { location: `/v1/sync-requests/${request.id}` },
});

const disabled = () =>
  new ApiError(409, "source-disabled", "This source is disabled. Enable it first.");

function window(fromText: string, toText: string) {
  let from: string;
  let to: string;
  try {
    from = toCalendarDate(fromText);
    to = toCalendarDate(toText);
  } catch {
    throw new ApiError(400, "invalid-date", "`from` and `to` must be real dates, YYYY-MM-DD.");
  }
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!(days > 0 && days <= 731)) {
    throw new ApiError(400, "invalid-window", "`to` must be 1 to 731 days after `from`.");
  }
  return { from, to };
}

function encodeCursor(value: unknown): string | null {
  return value === undefined ? null : Buffer.from(JSON.stringify(value)).toString("base64url");
}

const badCursor = () => new ApiError(400, "invalid-cursor", "The cursor is not one this API gave.");

function decodeCursor<T>(cursor: string, kind: "string" | "object"): T {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      kind === "string" ? typeof value === "string" : value !== null && typeof value === "object"
    ) {
      if (kind === "object") {
        const { position, id } = value as Record<string, unknown>;
        // Exactly what Postgres wrote, so Postgres can always read it back.
        if (
          typeof position !== "string" ||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(position) ||
          Number.isNaN(Date.parse(position)) ||
          typeof id !== "string" ||
          !/^[0-9a-f-]{36}$/.test(id)
        ) {
          throw badCursor();
        }
      }
      return value as T;
    }
  } catch {
    // Falls through to the one answer below.
  }
  throw badCursor();
}
