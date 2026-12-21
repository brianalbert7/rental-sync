/**
 * The calendars the service reads. A link is checked, then encrypted before it
 * reaches the database, and is decrypted only to be read.
 */

import type { Pool } from "pg";
import { normalizeFeedUrl } from "rental-sync/fetch";
import type { Keyring } from "../links.js";

export interface NewSource {
  readonly id: string;
  readonly timeZone: string;
  /** A credential. Never logged, returned or stored as text. */
  readonly link: string;
}

/** A source as anyone may see it: never with its link. */
export interface Source {
  readonly id: string;
  readonly timeZone: string;
  readonly linkKeyVersion: number;
}

export class SourceRefused extends Error {
  override readonly name = "SourceRefused";
}

/**
 * The library's own check: `https` (or `webcal`), a host name, no user name or
 * password, no other port. Addresses are checked again at every connection,
 * because a name can point somewhere else by then.
 */
function checkedLink(link: string): string {
  const normalized = normalizeFeedUrl(link);
  if (!normalized || PRIVATE_NAME.test(new URL(normalized).hostname.replace(/\.$/, ""))) {
    throw new SourceRefused("The calendar link is not a public https address.");
  }
  return normalized;
}

/**
 * Names that are private by convention, refused early so the mistake is seen
 * when the link is saved. Not the real defence: a public name can point to a
 * private address, which the download refuses at every connection.
 */
const PRIVATE_NAME = /^[^.]+$|\.(localhost|local|internal|lan|home\.arpa|corp|intranet)\.?$/i;

/** The same rule as the table's check, so a bad ID never reaches the database. */
const SOURCE_ID = /^[a-z0-9][a-z0-9._/-]{0,127}$/;

export async function addSource(pool: Pool, keys: Keyring, source: NewSource): Promise<Source> {
  if (!SOURCE_ID.test(source.id)) {
    throw new SourceRefused("A source ID is 1 to 128 of a-z, 0-9, '.', '_', '/' and '-'.");
  }
  if (!isTimeZone(source.timeZone)) throw new SourceRefused("Unknown time zone.");
  const { ciphertext, keyVersion } = keys.encrypt(checkedLink(source.link), source.id);
  const { rows } = await pool.query<{ id: string }>(
    `insert into sources (id, time_zone, link_ciphertext, link_key_version)
     values ($1, $2, $3, $4) on conflict (id) do nothing returning id`,
    [source.id, source.timeZone, ciphertext, keyVersion],
  );
  if (rows.length === 0) throw new SourceRefused("A source with this ID exists already.");
  return { id: source.id, timeZone: source.timeZone, linkKeyVersion: keyVersion };
}

export async function getSource(pool: Pool, id: string): Promise<Source | null> {
  const { rows } = await pool.query<{ id: string; time_zone: string; link_key_version: number }>(
    "select id, time_zone, link_key_version from sources where id = $1",
    [id],
  );
  const row = rows[0];
  return row ? { id: row.id, timeZone: row.time_zone, linkKeyVersion: row.link_key_version } : null;
}

/** The link in clear, for reading the calendar. Null for an unknown source. */
export async function readLink(pool: Pool, keys: Keyring, id: string): Promise<string | null> {
  const { rows } = await pool.query<{ link_ciphertext: Buffer; link_key_version: number }>(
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
