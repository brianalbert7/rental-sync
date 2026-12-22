/**
 * What an outbound calendar says: the nights every other calendar of the
 * property holds, from one consistent snapshot, through the library's
 * `outboundRanges` (never the site's own nights, never suspected copies) and
 * `writeCalendar` (dates only).
 *
 * A calendar that cannot be trusted is not sent at all. An empty file tells a
 * site every night is free, so "I don't know" must be an error, never an
 * empty calendar.
 */

import type { Pool } from "pg";
import {
  type CalendarDate,
  type DateRange,
  dayAt,
  occupancyOf,
  outboundRanges,
  writeCalendar,
} from "rental-sync";
import { propertySnapshot } from "./db/attempts.js";
import type { OutboundCalendar } from "./db/outbound.js";
import { inTransaction } from "./db/queryable.js";
import { listSources } from "./db/sources.js";

export interface OutboundNights {
  readonly ranges: DateRange[];
  /**
   * Enabled calendars that belong in it but have never been read, so their
   * nights are unknown. Not served while above 0: the rest alone would tell
   * the site those nights are free.
   */
  readonly neverRead: number;
}

export async function outboundNights(
  pool: Pool,
  calendar: Pick<OutboundCalendar, "propertyId" | "destination">,
  now: Date,
): Promise<OutboundNights> {
  const { propertyId, destination } = calendar;
  const { sources, blocks, states } = await inTransaction(
    pool,
    async (db) => ({
      sources: await listSources(db, { propertyId }),
      ...(await propertySnapshot(db, propertyId)),
    }),
    "begin isolation level repeatable read read only",
  );
  // Disabled or not: a source never read holds nights nobody knows. One
  // that was read keeps what it held, and that is sent. A property with no
  // source at all is unknown too, not empty.
  const neverRead =
    sources.filter((s) => s.id !== destination && !states.get(s.id)?.lastReadAt).length +
    (sources.length === 0 ? 1 : 0);
  // A "likely copy" mark is honoured only while its source is enabled and
  // known to copy what it imports. Otherwise nothing would ever clear a wrong
  // mark, and a real booking would never be published.
  const copying = new Set(sources.filter((s) => s.enabled && s.copiesImports).map((s) => s.id));
  return {
    neverRead,
    ranges: outboundRanges(
      blocks.map((block) => {
        const occupancy = occupancyOf(block, propertyId);
        return copying.has(block.sourceId) ? occupancy : { ...occupancy, suspectedEcho: false };
      }),
      {
        propertyId,
        destination,
        today: earliestToday(
          now,
          sources.map((s) => s.timeZone),
        ),
      },
    ),
  };
}

/**
 * Today at the property. Its sources should share a time zone; if they do
 * not, the earliest "today" keeps the most nights, which is the safe side.
 */
function earliestToday(now: Date, timeZones: readonly string[]): CalendarDate {
  const days = (timeZones.length > 0 ? timeZones : ["UTC"]).map((zone) => dayAt(now, zone));
  // Dates as text sort in time order.
  return days.sort()[0] as CalendarDate;
}

/** The file a site downloads. Dates only: see `writeCalendar`. */
export function outboundText(
  calendar: Pick<OutboundCalendar, "calendarId">,
  ranges: readonly DateRange[],
  now: Date,
): string {
  return writeCalendar(ranges, { calendarId: calendar.calendarId, now });
}
