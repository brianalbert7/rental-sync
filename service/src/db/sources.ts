/**
 * The calendars the service reads. A link is checked, then encrypted before it
 * reaches the database, and is decrypted only to be read.
 */

import type { Pool } from "pg";
import { normalizeFeedUrl } from "rental-sync/fetch";
import type { Keyring } from "../links.js";
import type { Queryable } from "./queryable.js";

export interface NewSource {
  /** `property/name`. The part before the first slash is the property. */
  readonly id: string;
  readonly timeZone: string;
  /** A credential. Never logged, returned or stored as text. */
  readonly link: string;
  readonly everyMinutes?: number;
  readonly enabled?: boolean;
  readonly copiesImports?: boolean;
}

/** A source as anyone may see it: never with its link. */
export interface Source {
  readonly id: string;
  readonly propertyId: string;
  readonly timeZone: string;
  readonly everyMinutes: number;
  readonly enabled: boolean;
  /**
   * Whether its site puts what it imports from us into its own calendar
   * under new IDs. If so, such copies are marked and never published.
   */
  readonly copiesImports: boolean;
  readonly linkKeyVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RefusalCode =
  "invalid-id" | "invalid-time-zone" | "invalid-link" | "invalid-interval" | "source-exists";

/** A source that cannot be stored as asked. The message is written here and safe to show. */
export class SourceRefused extends Error {
  override readonly name = "SourceRefused";
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The library's own check: `https` (or `webcal`), a host name, no user name or
 * password, no other port. Addresses are checked again at every connection,
 * because a name can point somewhere else by then.
 */
function checkedLink(link: string): string {
  const normalized = normalizeFeedUrl(link);
  if (!normalized || PRIVATE_NAME.test(new URL(normalized).hostname.replace(/\.$/, ""))) {
    throw new SourceRefused("invalid-link", "The calendar link is not a public https address.");
  }
  return normalized;
}

/**
 * Names that are private by convention, refused early so the mistake is seen
 * when the link is saved. Not the real defence: a public name can point to a
 * private address, which the download refuses at every connection.
 */
const PRIVATE_NAME = /^[^.]+$|\.(localhost|local|internal|lan|home\.arpa|corp|intranet)\.?$/i;

/** The same rules as the table's checks, so a bad value never reaches the database. */
const SOURCE_ID = /^[a-z0-9][a-z0-9._/-]{0,127}$/;
const PROPERTY_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const COLUMNS = `id, property_id, time_zone, every_minutes, enabled, copies_imports,
  link_key_version, created_at, updated_at`;

interface Row {
  id: string;
  property_id: string;
  time_zone: string;
  every_minutes: number;
  enabled: boolean;
  copies_imports: boolean;
  link_key_version: number;
  created_at: Date;
  updated_at: Date;
}

const toSource = (row: Row): Source => ({
  id: row.id,
  propertyId: row.property_id,
  timeZone: row.time_zone,
  everyMinutes: row.every_minutes,
  enabled: row.enabled,
  copiesImports: row.copies_imports,
  linkKeyVersion: row.link_key_version,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

function checkInterval(minutes: number | undefined) {
  if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 15 && minutes <= 1440)) {
    throw new SourceRefused("invalid-interval", "Read every 15 to 1440 minutes.");
  }
}

export async function addSource(db: Queryable, keys: Keyring, source: NewSource): Promise<Source> {
  const propertyId = source.id.split("/")[0] ?? "";
  if (!SOURCE_ID.test(source.id) || !PROPERTY_ID.test(propertyId)) {
    throw new SourceRefused(
      "invalid-id",
      "A source ID is 1 to 128 of a-z, 0-9, '.', '_', '/' and '-', starting with its property.",
    );
  }
  if (!isTimeZone(source.timeZone))
    throw new SourceRefused("invalid-time-zone", "Unknown time zone.");
  checkInterval(source.everyMinutes);
  const { ciphertext, keyVersion } = keys.encrypt(checkedLink(source.link), source.id);
  const { rows } = await db.query<Row>(
    `insert into sources (id, property_id, time_zone, link_ciphertext, link_key_version,
       every_minutes, enabled, copies_imports)
     values ($1, $2, $3, $4, $5, coalesce($6, 60), coalesce($7, true), coalesce($8, false))
     on conflict (id) do nothing returning ${COLUMNS}`,
    [
      source.id,
      propertyId,
      source.timeZone,
      ciphertext,
      keyVersion,
      source.everyMinutes ?? null,
      source.enabled ?? null,
      source.copiesImports ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new SourceRefused("source-exists", "A source with this ID exists already.");
  return toSource(row);
}

/**
 * `lock`, inside a transaction: holds the row until it ends, so the source
 * cannot be removed under work that refers to it.
 */
export async function getSource(
  db: Queryable,
  id: string,
  { lock = false } = {},
): Promise<Source | null> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from sources where id = $1${lock ? " for share" : ""}`,
    [id],
  );
  return rows[0] ? toSource(rows[0]) : null;
}

export interface SourceFilter {
  readonly propertyId?: string;
  readonly enabled?: boolean;
  /** Only IDs after this one: keyset pagination, stable while rows are added. */
  readonly after?: string;
  /** Without one, every match. */
  readonly limit?: number;
}

/** In ID order. Asks for one more than `limit`, to know whether there is a next page. */
export async function listSources(db: Queryable, filter: SourceFilter): Promise<Source[]> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from sources
     where ($1::text is null or property_id = $1)
       and ($2::boolean is null or enabled = $2)
       and ($3::text is null or id collate "C" > $3)
     order by id collate "C" limit $4`,
    [
      filter.propertyId ?? null,
      filter.enabled ?? null,
      filter.after ?? null,
      filter.limit === undefined ? null : filter.limit + 1,
    ],
  );
  return rows.map(toSource);
}

export interface SourceChange {
  readonly timeZone?: string;
  readonly everyMinutes?: number;
  readonly enabled?: boolean;
  readonly copiesImports?: boolean;
  /** A new link replaces the old, encrypted with the current key. */
  readonly link?: string;
}

export async function changeSource(
  db: Queryable,
  keys: Keyring,
  id: string,
  change: SourceChange,
): Promise<Source | null> {
  if (change.timeZone !== undefined && !isTimeZone(change.timeZone)) {
    throw new SourceRefused("invalid-time-zone", "Unknown time zone.");
  }
  checkInterval(change.everyMinutes);
  const link = change.link === undefined ? null : keys.encrypt(checkedLink(change.link), id);
  const { rows } = await db.query<Row>(
    `update sources set
       time_zone = coalesce($2, time_zone),
       every_minutes = coalesce($3, every_minutes),
       enabled = coalesce($4, enabled),
       link_ciphertext = coalesce($5, link_ciphertext),
       link_key_version = coalesce($6, link_key_version),
       copies_imports = coalesce($7, copies_imports),
       updated_at = now()
     where id = $1 returning ${COLUMNS}`,
    [
      id,
      change.timeZone ?? null,
      change.everyMinutes ?? null,
      change.enabled ?? null,
      link?.ciphertext ?? null,
      link?.keyVersion ?? null,
      change.copiesImports ?? null,
    ],
  );
  return rows[0] ? toSource(rows[0]) : null;
}

/** The link in clear, for reading the calendar. Null for an unknown source. */
export async function readLink(db: Queryable, keys: Keyring, id: string): Promise<string | null> {
  const { rows } = await db.query<{ link_ciphertext: Buffer; link_key_version: number }>(
    "select link_ciphertext, link_key_version from sources where id = $1",
    [id],
  );
  const row = rows[0];
  if (!row) return null;
  return keys.decrypt({ ciphertext: row.link_ciphertext, keyVersion: row.link_key_version }, id);
}

/**
 * Encrypts every link with the current key, one row at a time, each in its own
 * short transaction. Safe to stop and run again. Returns how many were changed.
 * Afterwards the old key can be removed from `LINK_KEYS`.
 */
export async function reencryptLinks(pool: Pool, keys: Keyring): Promise<number> {
  let changed = 0;
  for (;;) {
    const db = await pool.connect();
    let broken = false;
    try {
      await db.query("begin");
      const { rows } = await db.query<{
        id: string;
        link_ciphertext: Buffer;
        link_key_version: number;
      }>(
        // SKIP LOCKED: two runs at once share the work instead of waiting.
        `select id, link_ciphertext, link_key_version from sources
         where link_key_version <> $1 order by id limit 1 for update skip locked`,
        [keys.current],
      );
      const row = rows[0];
      if (!row) {
        await db.query("commit");
        return changed;
      }
      const link = keys.decrypt(
        { ciphertext: row.link_ciphertext, keyVersion: row.link_key_version },
        row.id,
      );
      const { ciphertext, keyVersion } = keys.encrypt(link, row.id);
      await db.query(
        `update sources set link_ciphertext = $2, link_key_version = $3, updated_at = now()
         where id = $1`,
        [row.id, ciphertext, keyVersion],
      );
      await db.query("commit");
      changed++;
    } catch (error) {
      await db.query("rollback").catch(() => {
        broken = true;
      });
      throw error;
    } finally {
      db.release(broken);
    }
  }
}

function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone.length <= 64;
  } catch {
    return false;
  }
}
