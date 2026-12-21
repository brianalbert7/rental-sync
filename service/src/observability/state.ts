/**
 * The service's state as an operator sees it, read from Postgres: sources by
 * freshness, nights held, releases waiting, the queue, and live workers. The
 * same reading feeds `GET /v1/status` and the gauges in `/metrics`.
 */

import type { Pool } from "pg";
import type { Registry } from "prom-client";
import { type Freshness, freshness, type SourceState } from "rental-sync";
import { inTransaction } from "../db/queryable.js";

/** When a source counts as stale: three missed reads, and never under six hours. */
export const staleAfterMs = (everyMinutes: number) => Math.max(3 * everyMinutes, 360) * 60_000;

/** A worker that has not written for this long counts as gone. It writes every 10 s. */
export const WORKER_ALIVE_MS = 30_000;

export interface SourceStatus {
  readonly id: string;
  readonly enabled: boolean;
  readonly freshness: Freshness;
  readonly lastCompleteAt: string | null;
  readonly consecutiveFailures: number;
  readonly blocks: number;
  /** Nights from today (UTC) on that the source holds. */
  readonly nightsHeld: number;
  readonly releasesWaiting: number;
}

export interface ServiceState {
  readonly sources: readonly SourceStatus[];
  readonly jobs: {
    readonly queued: { readonly sync: number; readonly approve: number };
    readonly running: { readonly sync: number; readonly approve: number };
    /** How long the oldest job that could run has waited. 0 if none waits. */
    readonly oldestReadySeconds: number;
  };
  readonly workersAlive: number;
}

/**
 * One consistent reading, in a read-only transaction. The server gives up on
 * a query after 2 s; callers also wrap it in `bounded`, which gives up after
 * 2 s on the client's side, for when the server cannot be reached at all.
 */
export function readState(pool: Pool, now: Date): Promise<ServiceState> {
  const today = now.toISOString().slice(0, 10);
  return inTransaction(
    pool,
    async (db) => {
      await db.query("set local statement_timeout = 2000");
      const sources = await db.query<{
        id: string;
        enabled: boolean;
        every_minutes: number;
        state: SourceState | null;
      }>(
        `select s.id, s.enabled, s.every_minutes, ss.state
         from sources s left join sync_sources ss on ss.source_id = s.id order by s.id`,
      );
      const blocks = await db.query<{
        source_id: string;
        blocks: number;
        waiting: number;
        nights: number;
      }>(
        // Ranges end on the day of departure, which is not a night held.
        `select b.source_id, count(*)::int as blocks, count(b.pending_release)::int as waiting,
           coalesce(sum((
             select sum(greatest(0, (r->>'end')::date - greatest((r->>'start')::date, $1::date)))
             from jsonb_array_elements(b.ranges) r
           )), 0)::int as nights
         from blocks b group by b.source_id`,
        [today],
      );
      const jobs = await db.query<{ kind: "sync" | "approve"; status: string; n: number }>(
        `select kind, status, count(*)::int as n from sync_requests
         where status in ('queued', 'running') group by kind, status`,
      );
      const oldest = await db.query<{ seconds: number | null }>(
        `select extract(epoch from now() - min(run_after))::float8 as seconds
         from sync_requests where status = 'queued' and run_after <= now()`,
      );
      const workers = await db.query<{ n: number }>(
        "select count(*)::int as n from workers where seen_at > now() - make_interval(secs => $1)",
        [WORKER_ALIVE_MS / 1000],
      );

      const held = new Map(blocks.rows.map((row) => [row.source_id, row]));
      const count = (kind: string, status: string) =>
        jobs.rows.find((row) => row.kind === kind && row.status === status)?.n ?? 0;
      return {
        sources: sources.rows.map((row) => ({
          id: row.id,
          enabled: row.enabled,
          freshness: freshness(row.state, now, staleAfterMs(row.every_minutes)),
          lastCompleteAt: row.state?.lastCompleteAt ?? null,
          consecutiveFailures: row.state?.consecutiveFailures ?? 0,
          blocks: held.get(row.id)?.blocks ?? 0,
          nightsHeld: held.get(row.id)?.nights ?? 0,
          releasesWaiting: held.get(row.id)?.waiting ?? 0,
        })),
        jobs: {
          queued: { sync: count("sync", "queued"), approve: count("approve", "queued") },
          running: { sync: count("sync", "running"), approve: count("approve", "running") },
          oldestReadySeconds: Math.max(0, oldest.rows[0]?.seconds ?? 0),
        },
        workersAlive: workers.rows[0]?.n ?? 0,
      };
    },
    "begin read only",
  );
}

const FRESHNESS: readonly Freshness[] = ["current", "incomplete", "stale", "never-read"];

type Sample = { readonly value: number; readonly labels?: Readonly<Record<string, string>> };

/**
 * Gauges of the database's state, read when Prometheus scrapes: one reading
 * per scrape, shared by every gauge in it. If the database does not answer,
 * `rental_sync_database_up` is 0 and the other gauges are left out, not shown
 * with old values, or zeros, that would look like facts.
 *
 * Plain metric objects rather than prom-client gauges: a gauge with no labels
 * always shows a value, and here no value is the honest answer.
 */
export function stateGauges(registry: Registry, read: () => Promise<ServiceState>): void {
  // prom-client asks every metric of a scrape at once. `read` shares a reading
  // in progress (see `bounded`), so the gauges of one scrape agree.
  const current = () => read().catch(() => null);
  const gauge = (
    name: string,
    help: string,
    samples: (state: ServiceState | null) => readonly Sample[],
  ) => {
    registry.registerMetric({
      name,
      help,
      type: "gauge",
      get: async () => ({
        name,
        help,
        type: "gauge",
        values: samples(await current()),
        aggregator: "sum",
      }),
    } as unknown as Parameters<Registry["registerMetric"]>[0]);
  };
  const perSource = (state: ServiceState | null, value: (s: SourceStatus) => number | null) =>
    (state?.sources ?? []).flatMap((s) => {
      const n = value(s);
      return n === null ? [] : [{ value: n, labels: { source: s.id } }];
    });

  gauge(
    "rental_sync_database_up",
    "1 if the database answered this scrape within 2 s, else 0, even if the network to it stalls.",
    (state) => [{ value: state ? 1 : 0 }],
  );
  gauge("rental_sync_sources", "Enabled sources, by freshness.", (state) =>
    state
      ? FRESHNESS.map((value) => ({
          value: state.sources.filter((s) => s.enabled && s.freshness === value).length,
          labels: { freshness: value },
        }))
      : [],
  );
  gauge(
    "rental_sync_source_last_complete_read_timestamp_seconds",
    "When each source was last read completely. Absent if never.",
    (state) =>
      perSource(state, (s) => (s.lastCompleteAt ? Date.parse(s.lastCompleteAt) / 1000 : null)),
  );
  gauge(
    "rental_sync_source_consecutive_failures",
    "Attempts in a row that could not use each source's calendar.",
    (state) => perSource(state, (s) => s.consecutiveFailures),
  );
  gauge(
    "rental_sync_nights_held",
    "Nights from today (UTC) on that each source holds closed.",
    (state) => perSource(state, (s) => s.nightsHeld),
  );
  gauge(
    "rental_sync_releases_waiting",
    "Releases waiting for a person's approval, by source.",
    (state) => perSource(state, (s) => s.releasesWaiting),
  );
  gauge("rental_sync_jobs", "Jobs waiting or running, by kind.", (state) =>
    state
      ? (["queued", "running"] as const).flatMap((status) =>
          (["sync", "approve"] as const).map((kind) => ({
            value: state.jobs[status][kind],
            labels: { kind, status },
          })),
        )
      : [],
  );
  gauge(
    "rental_sync_queue_oldest_ready_seconds",
    "How long the oldest job that could run has waited. 0 if none.",
    (state) => (state ? [{ value: state.jobs.oldestReadySeconds }] : []),
  );
  gauge(
    "rental_sync_workers_alive",
    "Workers that wrote their heartbeat in the last 30 s.",
    (state) => (state ? [{ value: state.workersAlive }] : []),
  );
}
