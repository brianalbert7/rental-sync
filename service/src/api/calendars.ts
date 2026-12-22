/**
 * Outbound calendars (milestone 7): the routes that make and stop them, which
 * need an API token like the rest of `/v1`, and the one that serves them,
 * which needs only the secret in its link, because booking sites cannot send
 * a token.
 */

import { Type, type TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  addOutbound,
  calendarPath,
  getOutbound,
  listOutbound,
  markServed,
  type OutboundCalendar,
  OutboundRefused,
  outboundByToken,
  replaceOutboundToken,
  revokeOutbound,
} from "../db/outbound.js";
import { inTransaction } from "../db/queryable.js";
import { withTimeout } from "../observability/bounded.js";
import { codeOf } from "../observability/log.js";
import { outboundNights, outboundText } from "../outbound.js";
import { ApiError, notFound } from "./problems.js";
import * as S from "./schemas.js";

/** As shown to API clients: the destination by its name within the property. */
export function calendarView(calendar: OutboundCalendar) {
  return {
    id: calendar.id,
    propertyId: calendar.propertyId,
    destination:
      calendar.destination === null
        ? null
        : calendar.destination.slice(calendar.propertyId.length + 1),
    calendarId: calendar.calendarId,
    createdAt: calendar.createdAt,
    linkChangedAt: calendar.tokenChangedAt,
    revokedAt: calendar.revokedAt,
    lastServedAt: calendar.lastServedAt,
  };
}

/**
 * An answer that holds a secret is never stored, and a stored answer is what
 * an Idempotency-Key replays. So such a request with a key is refused, rather
 * than the key being silently ignored, which would let a client believe a
 * retry is safe.
 */
function refuseIdempotencyKey(request: FastifyRequest) {
  if (request.headers["idempotency-key"] !== undefined) {
    throw new ApiError(
      400,
      "idempotency-not-supported",
      "This answer holds a secret, so it is never stored to be replayed. Send it without an Idempotency-Key.",
    );
  }
}

const withLink = (reply: FastifyReply, calendar: OutboundCalendar, token: string) => {
  // Kept out of every cache on the way.
  reply.header("cache-control", "no-store");
  return { calendar: calendarView(calendar), path: calendarPath(token) };
};

const refused = (error: unknown): never => {
  if (error instanceof OutboundRefused) {
    const status =
      error.code === "destination-unknown" || error.code === "property-unknown" ? 400 : 409;
    throw new ApiError(status, error.code, error.message);
  }
  throw error;
};

/** Under `/v1`, so the scope's token check applies. */
export async function manageCalendars(app: FastifyInstance, pool: Pool) {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ["calendars"];

  api.post(
    "/v1/properties/:propertyId/calendars",
    {
      schema: {
        tags,
        summary: "Publish a calendar for one site",
        description:
          "Makes a calendar of the nights this property's other calendars hold, for one site to import, and returns its secret link once. The site is never sent its own nights. Not idempotent on purpose: the answer holds a secret, which is never stored.",
        params: S.PropertyParams,
        body: S.NewCalendar,
        response: { 201: S.OutboundCalendarWithLink, ...S.errors(400, 401, 409) },
      },
    },
    async (request, reply) => {
      refuseIdempotencyKey(request);
      const { propertyId } = request.params;
      const { destination } = request.body;
      const made = await inTransaction(pool, (db) =>
        addOutbound(db, propertyId, destination === null ? null : `${propertyId}/${destination}`),
      ).catch(refused);
      request.log.info(
        { event: "calendar-published", calendar: made.calendar.id },
        "outbound calendar made",
      );
      reply
        .status(201)
        .header("location", `/v1/properties/${propertyId}/calendars/${made.calendar.id}`);
      return withLink(reply, made.calendar, made.token);
    },
  );

  api.get(
    "/v1/properties/:propertyId/calendars",
    {
      schema: {
        tags,
        summary: "The property's published calendars, stopped ones included",
        params: S.PropertyParams,
        response: { 200: S.OutboundCalendarList, ...S.errors(400, 401) },
      },
    },
    async (request) => ({
      items: (await listOutbound(pool, request.params.propertyId)).map(calendarView),
    }),
  );

  api.get(
    "/v1/properties/:propertyId/calendars/:id",
    {
      schema: {
        tags,
        summary: "One published calendar",
        params: S.CalendarParams,
        response: { 200: S.OutboundCalendar, ...S.errors(400, 401, 404) },
      },
    },
    async (request) => {
      const found = await getOutbound(pool, request.params.propertyId, request.params.id);
      if (!found) throw notFound("Calendar");
      return calendarView(found);
    },
  );

  api.post(
    "/v1/properties/:propertyId/calendars/:id/link",
    {
      schema: {
        tags,
        summary: "Replace a calendar's secret link",
        description:
          "The old link stops working at once. The calendar keeps its ID, so the site sees the same events once it is given the new link.",
        params: S.CalendarParams,
        response: { 200: S.OutboundCalendarWithLink, ...S.errors(400, 401, 404) },
      },
    },
    async (request, reply) => {
      refuseIdempotencyKey(request);
      const replaced = await replaceOutboundToken(
        pool,
        request.params.propertyId,
        request.params.id,
      );
      if (!replaced) throw notFound("Working calendar");
      request.log.info(
        { event: "calendar-link-replaced", calendar: replaced.calendar.id },
        "outbound calendar link replaced",
      );
      return withLink(reply, replaced.calendar, replaced.token);
    },
  );

  api.delete(
    "/v1/properties/:propertyId/calendars/:id",
    {
      schema: {
        tags,
        summary: "Stop a calendar",
        description:
          "Its link answers 404 from now on. It stays listed, and its events are still recognised if a site sends them back.",
        params: S.CalendarParams,
        response: { 204: { type: "null", description: "Stopped." }, ...S.errors(400, 401, 404) },
      },
    },
    async (request, reply) => {
      const stopped = await revokeOutbound(pool, request.params.propertyId, request.params.id);
      if (!stopped) throw notFound("Calendar");
      request.log.info(
        { event: "calendar-stopped", calendar: stopped.id },
        "outbound calendar stopped",
      );
      return (reply as FastifyReply).status(204).send();
    },
  );
}

export interface ServeOptions {
  readonly pool: Pool;
  readonly now?: () => Date;
  /** How long the database may take before the answer is 503. Default 5 s. */
  readonly timeoutMs?: number;
}

/**
 * `GET /calendars/{secret}.ics`, outside `/v1`: a booking site sends no token.
 * The route is logged and counted by its pattern, so the secret never reaches
 * a log line or a metric. A wrong, stopped or replaced secret gets the same
 * answer as an address that does not exist.
 */
export async function serveCalendars(app: FastifyInstance, options: ServeOptions) {
  const { pool } = options;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? 5_000;
  const nothingHere = () => new ApiError(404, "no-such-route", "There is nothing at this address.");

  app.withTypeProvider<TypeBoxTypeProvider>().get(
    "/calendars/:file",
    {
      schema: {
        tags: ["calendars"],
        summary: "A published calendar, for a booking site to import",
        description:
          "Dates only: every event says `Not available`, with no names, sources or reasons, and nights that touch are one event. Event IDs come from the dates, so they stay the same between downloads. Never an empty file in place of an error: 503 when the nights cannot be read, or while a calendar that belongs in it has never been read.",
        security: [],
        // Unbounded here: any wrong path gets the same 404, the pattern bounds it.
        params: Type.Object({ file: Type.String() }),
        response: {
          200: {
            description: "The calendar.",
            content: { "text/calendar": { schema: { type: "string" } } },
          },
          ...S.errors(404, 503),
        },
      },
    },
    async (request, reply) => {
      // Headers on every answer, errors too: the link is a secret.
      reply.header("cache-control", "no-store");
      reply.header("referrer-policy", "no-referrer");
      reply.header("x-robots-tag", "noindex, nofollow");
      const token = /^(rsc_[A-Za-z0-9_-]{43})\.ics$/.exec(request.params.file)?.[1];
      if (!token) throw nothingHere();
      const at = now();
      const answer = await withTimeout(
        (async () => {
          const calendar = await outboundByToken(pool, token);
          if (!calendar) return null;
          return { calendar, nights: await outboundNights(pool, calendar, at) };
        })(),
        timeoutMs,
      ).catch((error: unknown) => {
        request.log.warn(
          { event: "calendar-unreadable", code: codeOf(error) },
          "calendar not served",
        );
        throw unavailable(reply, "The nights cannot be read right now.");
      });
      if (!answer) throw nothingHere();
      const { calendar, nights } = answer;
      if (nights.neverRead > 0) {
        request.log.info(
          { event: "calendar-waiting", calendar: calendar.id, neverRead: nights.neverRead },
          "calendar not served: a source was never read",
        );
        throw unavailable(reply, "A calendar this one is made from has not been read yet.");
      }
      // For the operator's "last downloaded". Never worth failing the answer for.
      await withTimeout(markServed(pool, calendar.id), 1_000).catch(() => {});
      request.log.info(
        { event: "calendar-served", calendar: calendar.id, events: nights.ranges.length },
        "calendar served",
      );
      return reply
        .type("text/calendar; charset=utf-8")
        .header("content-disposition", 'inline; filename="availability.ics"')
        .send(outboundText(calendar, nights.ranges, at));
    },
  );
}

/** Sites retry later; five minutes is far sooner than they refresh anyway. */
function unavailable(reply: FastifyReply, title: string) {
  reply.header("retry-after", "300");
  return new ApiError(503, "calendar-unavailable", title);
}
