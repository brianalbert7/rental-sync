/** A source's sync history, newest first, a page at a time. */

import type { Attempt, ExternalBlock, SourceState } from "rental-sync";
import type { Queryable } from "./queryable.js";

export interface AttemptFilter {
  readonly result?: Attempt["result"];
  /** Only attempts older than this one: keyset pagination. */
  readonly before?: string;
  readonly limit: number;
}

export async function listAttempts(
  db: Queryable,
  sourceId: string,
  filter: AttemptFilter,
): Promise<{ id: string; attempt: Attempt }[]> {
  const { rows } = await db.query<{ id: string; attempt: Attempt }>(
    // ORDER BY names the table's column: a bare `id` would be the text in the
    // select list, which sorts "9" after "10".
    `select id::text, attempt from attempts
     where source_id = $1
       and ($2::text is null or attempt->>'result' = $2)
       and ($3::bigint is null or attempts.id < $3)
     order by attempts.id desc limit $4`,
    [sourceId, filter.result ?? null, filter.before ?? null, filter.limit + 1],
  );
  return rows;
}

/**
 * Every block at a property, and every source's state. Blocks of a source that
 * no longer exists still close nights, so they are included. Source IDs start
 * with `property/`; the range below is that prefix, which the primary key's
 * index can use, as `split_part` could not. For one consistent picture, call
 * it in a repeatable-read transaction.
 */
export async function propertySnapshot(
  db: Queryable,
  propertyId: string,
): Promise<{ blocks: ExternalBlock[]; states: Map<string, SourceState> }> {
  const range = [`${propertyId}/`, `${propertyId}0`];
  const blocks = await db.query<{
    source_id: string;
    key: string;
    ranges: ExternalBlock["ranges"];
    pending_release: ExternalBlock["pendingRelease"];
    echo: ExternalBlock["echo"];
  }>(
    `select source_id, key, ranges, pending_release, echo from blocks
     where source_id collate "C" >= $1 and source_id collate "C" < $2
     order by source_id collate "C", key collate "C"`,
    range,
  );
  const states = await db.query<{ source_id: string; state: SourceState | null }>(
    `select source_id, state from sync_sources
     where source_id collate "C" >= $1 and source_id collate "C" < $2`,
    range,
  );
  return {
    blocks: blocks.rows.map((row) => ({
      sourceId: row.source_id,
      key: row.key,
      ranges: row.ranges,
      pendingRelease: row.pending_release,
      echo: row.echo,
    })),
    states: new Map(
      states.rows.flatMap((row) => (row.state ? [[row.source_id, row.state] as const] : [])),
    ),
  };
}
