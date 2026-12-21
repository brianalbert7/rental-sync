/**
 * The job queue, in Postgres: `sync_requests` rows, taken by workers with
 * `for update skip locked` and held with a lease. No other queue is needed: a
 * few thousand calendars, each read every hour or so, is a handful of rows a
 * minute, and the jobs then commit to the same database as their results.
 *
 * Times for leases, retries and the schedule are the database's `now()`, so
 * workers on machines whose clocks disagree still agree with each other.
 */

import type { Pool } from "pg";
import type { Queryable } from "../db/queryable.js";

export interface Job {
  readonly id: string;
  readonly sourceId: string;
  readonly kind: "sync" | "approve";
  readonly releaseId: string | null;
  /** This try, counting from 1. */
  readonly tries: number;
  /** The fencing token: every write checks that the lease is still this one. */
  readonly leaseToken: string;
  /** The API request that queued it; null if the schedule did. */
  readonly requestId: string | null;
}

/**
 * Queues a sync for each enabled source whose library state says it is due,
 * unless one is already waiting or running. A source whose last job failed
 * waits its normal interval, so a broken one is not retried in a tight loop.
 * Any worker may call this at any time: the unique index on waiting syncs
 * makes two calls at once queue each source once.
 */
export async function enqueueDue(db: Queryable): Promise<number> {
  const { rowCount } = await db.query(
    `insert into sync_requests (source_id, kind, origin)
     select s.id, 'sync', 'schedule' from sources s
     left join sync_sources ss on ss.source_id = s.id
     where s.enabled
       and (ss.state is null or (ss.state->>'nextAttemptAt')::timestamptz <= now())
       and not exists (
         select 1 from sync_requests r where r.source_id = s.id
         and (r.status in ('queued', 'running')
           or (r.status = 'failed' and r.kind = 'sync'
             and r.finished_at > now() - make_interval(mins => s.every_minutes))))
     on conflict (source_id) where status = 'queued' and kind = 'sync' do nothing`,
  );
  return rowCount ?? 0;
}

/**
 * Takes the oldest waiting job whose time has come, for a source no other
 * worker is working on. `skip locked`: workers never wait for each other, and
 * never take the same job. Null when there is nothing to do, or when another
 * worker took a job of the same source at the same moment (the unique index
 * on running jobs refuses the second): the caller just asks again later.
 */
export async function claim(pool: Pool, leaseMs: number): Promise<Job | null> {
  try {
    const { rows } = await pool.query<{
      id: string;
      source_id: string;
      kind: Job["kind"];
      release_id: string | null;
      tries: number;
      lease_token: string;
      request_id: string | null;
    }>(
      `with next as (
         select q.id from sync_requests q
         where q.status = 'queued' and q.run_after <= now()
           and not exists (
             select 1 from sync_requests r where r.source_id = q.source_id and r.status = 'running')
         order by q.run_after, q.created_at
         limit 1
         for update of q skip locked)
       update sync_requests j set status = 'running', tries = j.tries + 1,
         lease_token = gen_random_uuid(),
         lease_until = now() + $1 * interval '1 millisecond',
         started_at = coalesce(j.started_at, now())
       from next where j.id = next.id
       returning j.id, j.source_id, j.kind, j.release_id, j.tries, j.lease_token, j.request_id`,
      [leaseMs],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      sourceId: row.source_id,
      kind: row.kind,
      releaseId: row.release_id,
      tries: row.tries,
      leaseToken: row.lease_token,
      requestId: row.request_id,
    };
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
}

/** Extends the lease. False if it is no longer this worker's: stop, and write nothing. */
export async function renew(pool: Pool, job: Job, leaseMs: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update sync_requests set lease_until = now() + $3 * interval '1 millisecond'
     where id = $1 and lease_token = $2 and status = 'running'`,
    [job.id, job.leaseToken, leaseMs],
  );
  return rowCount === 1;
}

/**
 * Inside a transaction, before any write: true if the lease is still ours. It
 * locks the job, so the lease cannot be taken away until the transaction ends,
 * and the source `for share`, so the source cannot be removed under it.
 *
 * The lease's time is not checked here, only its token: a lease that ran out
 * but was not yet given to anyone else is still ours, and nothing else wrote.
 */
export async function holdLease(db: Queryable, job: Job): Promise<boolean> {
  // The source first, then the job: the same order as removing a source,
  // which locks the source and then deletes its jobs. The other order could
  // deadlock against it.
  const source = await db.query("select 1 from sources where id = $1 for share", [job.sourceId]);
  if (source.rowCount !== 1) return false;
  const held = await db.query(
    `select 1 from sync_requests
     where id = $1 and lease_token = $2 and status = 'running' for update`,
    [job.id, job.leaseToken],
  );
  return held.rowCount === 1;
}

/** Inside the transaction that held the lease: the job is done. */
/**
 * Ends the job with its outcome. Returns whether the job opened a release, in
 * this try or an earlier one, whose save was kept although that try failed
 * afterwards: so it is counted and logged once, by the try that finishes.
 */
export async function finish(db: Queryable, job: Job, outcome: unknown): Promise<boolean> {
  const { rows } = await db.query<{ released: boolean }>(
    `update sync_requests set status = 'done', finished_at = now(),
       outcome = $3::jsonb || case when (outcome->>'released')::boolean
         then '{"released":true}'::jsonb else '{}'::jsonb end,
       lease_token = null, lease_until = null
     where id = $1 and lease_token = $2
     returning coalesce((outcome->>'released')::boolean, false) as released`,
    [job.id, job.leaseToken, JSON.stringify(outcome)],
  );
  return rows[0]?.released ?? false;
}

export interface RetryPolicy {
  /** Tries in all, then the job fails for good. */
  readonly maxTries: number;
  readonly firstDelayMs: number;
  readonly longestDelayMs: number;
  /** From 0 up to 1. */
  readonly random: () => number;
}

export const DEFAULT_RETRIES: RetryPolicy = {
  maxTries: 5,
  firstDelayMs: 5_000,
  longestDelayMs: 15 * 60_000,
  random: Math.random,
};

/**
 * Exponential backoff with jitter: about twice as long after each try, up to
 * a limit, and between half and all of that, so jobs that failed together do
 * not all come back together.
 */
export function backoffMs(tries: number, policy: RetryPolicy): number {
  const longest = Math.min(
    policy.firstDelayMs * 2 ** Math.max(0, tries - 1),
    policy.longestDelayMs,
  );
  return Math.round(longest * (0.5 + policy.random() / 2));
}

/**
 * A try failed for a reason of the service's own (the database, a bug, a
 * worker that died), not the calendar's: those are attempts, not failures.
 * Waits and tries again, or after the last try fails for good. A newer job of
 * the same kind already waiting takes its place instead, since it will do the
 * same work. `permanent` fails it at once, for a cause no retry can fix.
 *
 * Only while the lease is ours, or, from `reap`, after it ran out.
 */
export function retryLater(
  db: Queryable,
  job: Pick<Job, "id" | "tries">,
  code: string,
  policy: RetryPolicy,
  options: { leaseToken?: string | null; permanent?: boolean; expiredOnly?: boolean } = {},
): Promise<"retry" | "failed" | "replaced" | "lost"> {
  return onceMoreOnConflict(() => requeue(db, job, code, policy, options));
}

/**
 * A newer job of the same kind, inserted just before a requeue, trips the
 * unique index on waiting jobs: the statement's snapshot could not see it.
 * Run again, the statement sees it, and the job is marked replaced instead.
 */
async function onceMoreOnConflict<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if ((error as { code?: string }).code !== "23505") throw error;
    return work();
  }
}

async function requeue(
  db: Queryable,
  job: Pick<Job, "id" | "tries">,
  code: string,
  policy: RetryPolicy,
  {
    leaseToken = null as string | null,
    permanent = false,
    /** Only if the lease has run out, checked again under the row lock. */
    expiredOnly = false,
  } = {},
): Promise<"retry" | "failed" | "replaced" | "lost"> {
  const last = permanent || job.tries >= policy.maxTries;
  const failure = JSON.stringify({ try: job.tries, code });
  const { rows } = await db.query<{ status: string; replaced: boolean }>(
    `with job as (
       select id, source_id, kind, release_id from sync_requests
       where id = $1 and status = 'running' and ($2::uuid is null or lease_token = $2)
         and (not $6 or lease_until < now())
       for update),
     newer as (
       select 1 from sync_requests r, job
       where r.source_id = job.source_id and r.kind = job.kind
         and r.release_id is not distinct from job.release_id and r.status = 'queued')
     update sync_requests j set
       status = case when $3 then 'failed' when exists (select 1 from newer) then 'done'
         else 'queued' end,
       finished_at = case when $3 or exists (select 1 from newer) then now() end,
       run_after = now() + $4 * interval '1 millisecond',
       failures = j.failures || jsonb_build_array(
         jsonb_set($5::jsonb, '{at}', to_jsonb(now()))),
       -- A replaced job is settled: the newer one does its work. Whatever an
       -- earlier try already did (a release it opened) stays recorded.
       outcome = case when not $3 and exists (select 1 from newer)
         then coalesce(j.outcome, '{}') || '{"replaced":true}'::jsonb else j.outcome end,
       lease_token = null, lease_until = null
     from job where j.id = job.id
     returning j.status, coalesce((j.outcome->>'replaced')::boolean, false) as replaced`,
    [job.id, leaseToken, last, last ? 0 : backoffMs(job.tries, policy), failure, expiredOnly],
  );
  const row = rows[0];
  if (!row) return "lost";
  return row.status === "failed" ? "failed" : row.replaced ? "replaced" : "retry";
}

/**
 * Takes back jobs whose lease ran out: their worker died, hung or lost its
 * connection. Each counts as a failed try, so a job that kills its worker
 * every time stops after the last try instead of taking workers down forever.
 * Any worker may call this.
 */
export async function reap(pool: Pool, policy: RetryPolicy): Promise<number> {
  const { rows } = await pool.query<{ id: string; tries: number }>(
    `select id, tries from sync_requests
     where status = 'running' and lease_until < now()
     order by lease_until limit 100`,
  );
  let reaped = 0;
  for (const row of rows) {
    // One that cannot be taken back now is tried again next round; the rest go on.
    const done = await retryLater(pool, row, "lease-expired", policy, { expiredOnly: true }).catch(
      () => "lost" as const,
    );
    if (done !== "lost") reaped++;
  }
  return reaped;
}

/**
 * Gives a job back untouched, as if it had not been taken: for a worker that
 * is stopping and did not finish. The try is not counted.
 */
export async function release(pool: Pool, job: Job): Promise<void> {
  await onceMoreOnConflict(() => giveBack(pool, job));
}

async function giveBack(pool: Pool, job: Job): Promise<void> {
  await pool.query(
    `update sync_requests set status = 'queued', tries = greatest(tries - 1, 0),
       lease_token = null, lease_until = null
     where id = $1 and lease_token = $2 and status = 'running'
       and not exists (
         select 1 from sync_requests r where r.id <> $1 and r.source_id = sync_requests.source_id
         and r.kind = sync_requests.kind
         and r.release_id is not distinct from sync_requests.release_id and r.status = 'queued')`,
    [job.id, job.leaseToken],
  );
  // A newer one of the same kind waits: it will do this work.
  await pool.query(
    `update sync_requests set status = 'done', finished_at = now(),
       outcome = coalesce(outcome, '{}') || '{"replaced":true}', lease_token = null,
       lease_until = null
     where id = $1 and lease_token = $2 and status = 'running'`,
    [job.id, job.leaseToken],
  );
}
