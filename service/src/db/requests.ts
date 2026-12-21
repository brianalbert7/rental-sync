/**
 * Requests to read a source now, or to apply one approved release. The API
 * records them; the worker (milestone 3) carries them out.
 */

import type { Queryable } from "./queryable.js";

/** Asked to queue a request, but a worker kept taking the waiting one. Try again. */
export class QueueBusy extends Error {
  override readonly name = "QueueBusy";
}

/** What a finished job found. Counts and codes only. */
export interface JobOutcome {
  readonly result?: string;
  readonly changes?: number;
  readonly awaitingApproval?: number;
  readonly failure?: string | null;
  readonly released?: boolean;
  readonly skipped?: string;
  readonly replaced?: boolean;
}

export interface SyncRequest {
  readonly id: string;
  readonly sourceId: string;
  readonly kind: "sync" | "approve";
  readonly releaseId: string | null;
  readonly status: "queued" | "running" | "done" | "failed";
  readonly origin: "api" | "schedule";
  readonly tries: number;
  readonly runAfter: string;
  readonly outcome: JobOutcome | null;
  readonly failures: { try: number; at: string; code: string }[];
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  /**
   * `createdAt` to the microsecond, as Postgres keeps it, for cursors.
   * `createdAt` itself has milliseconds only, like every JavaScript date.
   */
  readonly position: string;
}

interface Row {
  id: string;
  source_id: string;
  kind: SyncRequest["kind"];
  release_id: string | null;
  status: SyncRequest["status"];
  origin: SyncRequest["origin"];
  tries: number;
  run_after: Date;
  outcome: SyncRequest["outcome"];
  failures: SyncRequest["failures"];
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  position: string;
}

const COLUMNS = `id, source_id, kind, release_id, status, origin, tries, run_after, outcome, failures,
  created_at, started_at,
  finished_at, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as position`;

const toRequest = (row: Row): SyncRequest => ({
  id: row.id,
  sourceId: row.source_id,
  kind: row.kind,
  releaseId: row.release_id,
  status: row.status,
  origin: row.origin,
  tries: row.tries,
  runAfter: row.run_after.toISOString(),
  outcome: row.outcome,
  failures: row.failures,
  createdAt: row.created_at.toISOString(),
  startedAt: row.started_at?.toISOString() ?? null,
  finishedAt: row.finished_at?.toISOString() ?? null,
  position: row.position,
});

/**
 * Queues a request, or returns the one of the same kind already waiting:
 * asking twice before the worker gets to it does the work once. `created` says
 * which. A unique index makes this hold under concurrency too.
 */
export async function queueRequest(
  db: Queryable,
  sourceId: string,
  releaseId: string | null,
  /** The API request that asked, so the worker's log lines can be found with its. */
  requestId: string | null = null,
  tries = 3,
): Promise<{ request: SyncRequest; created: boolean }> {
  const kind = releaseId === null ? "sync" : "approve";
  const target =
    kind === "sync"
      ? "(source_id) where status = 'queued' and kind = 'sync'"
      : "(source_id, release_id) where status = 'queued' and kind = 'approve'";
  const inserted = await db.query<Row>(
    `insert into sync_requests (source_id, kind, release_id, request_id) values ($1, $2, $3, $4)
     on conflict ${target} do nothing returning ${COLUMNS}`,
    [sourceId, kind, releaseId, requestId],
  );
  if (inserted.rows[0]) return { request: toRequest(inserted.rows[0]), created: true };
  const waiting = await db.query<Row>(
    `select ${COLUMNS} from sync_requests
     where source_id = $1 and kind = $2 and release_id is not distinct from $3 and status = 'queued'`,
    [sourceId, kind, releaseId],
  );
  const row = waiting.rows[0];
  // Picked up by a worker between the two statements: queue a new one.
  if (!row) {
    if (tries <= 1) throw new QueueBusy();
    return queueRequest(db, sourceId, releaseId, requestId, tries - 1);
  }
  return { request: toRequest(row), created: false };
}

export async function getRequest(db: Queryable, id: string): Promise<SyncRequest | null> {
  const { rows } = await db.query<Row>(`select ${COLUMNS} from sync_requests where id = $1`, [id]);
  return rows[0] ? toRequest(rows[0]) : null;
}

export interface RequestFilter {
  readonly status?: SyncRequest["status"];
  /** Only requests created before this one: keyset pagination, newest first. */
  readonly before?: { readonly position: string; readonly id: string };
  readonly limit: number;
}

export async function listRequests(
  db: Queryable,
  sourceId: string,
  filter: RequestFilter,
): Promise<SyncRequest[]> {
  const { rows } = await db.query<Row>(
    `select ${COLUMNS} from sync_requests
     where source_id = $1
       and ($2::text is null or status = $2)
       and ($3::timestamptz is null or (created_at, id) < ($3::timestamptz, $4::uuid))
     order by created_at desc, id desc limit $5`,
    [
      sourceId,
      filter.status ?? null,
      filter.before?.position ?? null,
      filter.before?.id ?? null,
      filter.limit + 1,
    ],
  );
  return rows.map(toRequest);
}
