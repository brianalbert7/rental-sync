/**
 * Calendars the service publishes for other sites to import. Each has a
 * secret link: whoever has it can read which nights are taken, so only its
 * SHA-256 is stored, and the secret is shown once, when it is made or
 * replaced.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Queryable } from "./queryable.js";

/** An outbound calendar as anyone with an API token may see it: never with its secret. */
export interface OutboundCalendar {
  readonly id: string;
  readonly propertyId: string;
  /** The source whose site imports it, or null for any other importer. */
  readonly destination: string | null;
  /** Public, inside every event ID. */
  readonly calendarId: string;
  readonly createdAt: string;
  readonly tokenChangedAt: string;
  readonly revokedAt: string | null;
  readonly lastServedAt: string | null;
}

const TOKEN = /^rsc_[A-Za-z0-9_-]{43}$/;

/** A new secret. `rsc_` tells secret scanners what it is, and tells it apart from an API token. */
export function newCalendarToken(): string {
  return `rsc_${randomBytes(32).toString("base64url")}`;
}

/** The stored form. 256 random bits: nothing to guess from the hash, so no salt is needed. */
export function hashCalendarToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const isCalendarToken = (text: string) => TOKEN.test(text);

/** Where a calendar is served, relative to the service's public address. */
export const calendarPath = (token: string) => `/calendars/${token}.ics`;

const COLUMNS = `id, property_id, destination, calendar_id, created_at, token_changed_at,
  revoked_at, last_served_at`;

interface Row {
  id: string;
  property_id: string;
  destination: string | null;
  calendar_id: string;
  created_at: Date;
  token_changed_at: Date;
  revoked_at: Date | null;
  last_served_at: Date | null;
}

const toCalendar = (row: Row): OutboundCalendar => ({
  id: row.id,
  propertyId: row.property_id,
  destination: row.destination,
  calendarId: row.calendar_id,
  createdAt: row.created_at.toISOString(),
  tokenChangedAt: row.token_changed_at.toISOString(),
  revokedAt: row.revoked_at?.toISOString() ?? null,
  lastServedAt: row.last_served_at?.toISOString() ?? null,
});

export type OutboundRefusal =
  "destination-unknown" | "destination-taken" | "property-unknown" | "too-many";

export class OutboundRefused extends Error {
  override readonly name = "OutboundRefused";
  constructor(
    readonly code: OutboundRefusal,
    message: string,
  ) {
    super(message);
  }
}

/** Working calendars a property may have. Each site needs one; 20 is far more than any listing has. */
export const MAX_CALENDARS = 20;

/**
 * Makes a calendar and returns it with its secret, which is not kept. Call it
 * in a transaction: the lock it takes keeps two requests from passing the
 * limit together.
 */
export async function addOutbound(
  db: Queryable,
  propertyId: string,
  destination: string | null,
): Promise<{ calendar: OutboundCalendar; token: string }> {
  // Serialises additions for one property, for the limit below.
  await db.query("select pg_advisory_xact_lock(hashtext('outbound:' || $1))", [propertyId]);
  if (destination !== null) {
    // Locked to the end of the transaction, so it cannot be removed meanwhile.
    const { rowCount } = await db.query(
      "select 1 from sources where id = $1 and property_id = $2 for share",
      [destination, propertyId],
    );
    if (rowCount === 0) {
      throw new OutboundRefused(
        "destination-unknown",
        "The destination is not a source of this property.",
      );
    }
    if (await outboundFor(db, destination)) throw taken();
  } else {
    // A calendar for a property nobody has added a source to is almost
    // certainly a typo, and could only ever answer 503.
    const { rowCount } = await db.query("select 1 from sources where property_id = $1 limit 1", [
      propertyId,
    ]);
    if (rowCount === 0) {
      throw new OutboundRefused("property-unknown", "This property has no sources yet.");
    }
  }
  const { rows: counted } = await db.query<{ n: number }>(
    "select count(*)::int as n from outbound_calendars where property_id = $1 and revoked_at is null",
    [propertyId],
  );
  if ((counted[0]?.n ?? 0) >= MAX_CALENDARS) {
    throw new OutboundRefused(
      "too-many",
      `A property can have ${MAX_CALENDARS} working calendars.`,
    );
  }
  const token = newCalendarToken();
  const { rows } = await db.query<Row>(
    `insert into outbound_calendars (property_id, destination, calendar_id, token_hash)
     values ($1, $2, $3, $4)
     on conflict (destination) where revoked_at is null and destination is not null do nothing
     returning ${COLUMNS}`,
    [propertyId, destination, randomUUID(), hashCalendarToken(token)],
  );
  const row = rows[0];
  if (!row) throw taken();
  return { calendar: toCalendar(row), token };
}

const taken = () =>
  new OutboundRefused(
    "destination-taken",
    "This site already has a calendar. Replace its link instead of making another.",
  );

export async function listOutbound(db: Queryable, propertyId: string): Promise<OutboundCalendar[]> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from outbound_calendars where property_id = $1
     order by created_at, id`,
    [propertyId],
  );
  return rows.map(toCalendar);
}

export async function getOutbound(
  db: Queryable,
  propertyId: string,
  id: string,
): Promise<OutboundCalendar | null> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from outbound_calendars where property_id = $1 and id = $2`,
    [propertyId, id],
  );
  return rows[0] ? toCalendar(rows[0]) : null;
}

/**
 * A new secret for a working calendar. The old link stops at once; the
 * calendar keeps its ID, so the importing site sees the same events.
 */
export async function replaceOutboundToken(
  db: Queryable,
  propertyId: string,
  id: string,
): Promise<{ calendar: OutboundCalendar; token: string } | null> {
  const token = newCalendarToken();
  const { rows } = await db.query<Row>(
    // Not downloaded yet under the new link.
    `update outbound_calendars set token_hash = $3, token_changed_at = now(), last_served_at = null
     where property_id = $1 and id = $2 and revoked_at is null
     returning ${COLUMNS}`,
    [propertyId, id, hashCalendarToken(token)],
  );
  return rows[0] ? { calendar: toCalendar(rows[0]), token } : null;
}

/** Stops a calendar: its link answers 404 from now on. Its ID is still recognised. */
export async function revokeOutbound(
  db: Queryable,
  propertyId: string,
  id: string,
): Promise<OutboundCalendar | null> {
  const { rows } = await db.query<Row>(
    `update outbound_calendars set revoked_at = coalesce(revoked_at, now())
     where property_id = $1 and id = $2
     returning ${COLUMNS}`,
    [propertyId, id],
  );
  return rows[0] ? toCalendar(rows[0]) : null;
}

/** The working calendar behind a secret, if any. */
export async function outboundByToken(
  db: Queryable,
  token: string,
): Promise<OutboundCalendar | null> {
  if (!isCalendarToken(token)) return null;
  // A lookup by hash: the time it takes depends on the hash, never on how much
  // of a secret was right, so there is nothing to learn from timing.
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from outbound_calendars where token_hash = $1 and revoked_at is null`,
    [hashCalendarToken(token)],
  );
  return rows[0] ? toCalendar(rows[0]) : null;
}

/** At most once a minute per calendar, so a busy feed does not write on every fetch. */
export async function markServed(db: Queryable, id: string): Promise<void> {
  await db.query(
    `update outbound_calendars set last_served_at = now()
     where id = $1 and (last_served_at is null or last_served_at < now() - interval '1 minute')`,
    [id],
  );
}

/**
 * Every calendar ID the property has ever published, stopped ones included:
 * a site may keep sending our events back for a while after a link changes.
 */
export async function ownCalendarIds(db: Queryable, propertyId: string): Promise<string[]> {
  const { rows } = await db.query<{ calendar_id: string }>(
    "select calendar_id from outbound_calendars where property_id = $1 order by calendar_id",
    [propertyId],
  );
  return rows.map((row) => row.calendar_id);
}

/** The working calendar a source's site imports, if it has one. */
export async function outboundFor(
  db: Queryable,
  destination: string,
): Promise<OutboundCalendar | null> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from outbound_calendars where destination = $1 and revoked_at is null`,
    [destination],
  );
  return rows[0] ? toCalendar(rows[0]) : null;
}
