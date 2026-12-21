/**
 * IDs the API shows instead of the library's. A block's key, and so the
 * library's release ID, contains the event's UID from the feed, which can hold
 * a guest's name or email address. These are hashes of the same facts: stable,
 * but they reveal nothing.
 */

import { createHash } from "node:crypto";
import type { PendingRelease } from "rental-sync";

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);

export const blockId = (sourceId: string, key: string) => `blk_${digest([sourceId, key])}`;

/**
 * Names one release of exact nights: any change to the reason, the nights, since
 * when they wait, or whether the whole feed vanished gives a new ID, so an old
 * approval cannot open nights that changed since. The library's own rule.
 */
export const releaseId = (
  sourceId: string,
  key: string,
  { reason, since, ranges, wholeFeedVanished }: PendingRelease,
) =>
  // Ranges as [start, end] pairs: Postgres keeps JSON objects with their keys
  // in its own order, so a release read back from the database and the same
  // release fresh from the planner would otherwise hash differently.
  `rel_${digest([sourceId, key, reason, since, ranges.map((r) => [r.start, r.end]), wholeFeedVanished])}`;
