/**
 * Metrics in Prometheus's text format, with prom-client.
 *
 * Two kinds, kept apart on purpose:
 * - Counters and histograms of what one process did: requests it answered,
 *   attempts it made. Each process keeps its own; Prometheus adds them up.
 * - Gauges of the state in the database: queue depth, freshness, nights held.
 *   Read from Postgres when scraped (state.ts), so they are right however
 *   many workers there are, and need no process to remember anything.
 *
 * Labels are bounded: route patterns, result and failure codes, and at most a
 * source ID. Never a URL, a host, a date or a request ID, each of which would
 * make a new series per value, and some of which are secrets.
 */

import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from "prom-client";
import { VERSION } from "./log.js";

export { Registry };

/** A registry with the process's own metrics (memory, CPU, event loop) and its build. */
export function newRegistry(component: "api" | "worker"): Registry {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  new Gauge({
    name: "rental_sync_build_info",
    help: "Always 1. Which version, and which process.",
    labelNames: ["component", "version"],
    registers: [registry],
  }).set({ component, version: VERSION }, 1);
  return registry;
}

export function httpMetrics(registry: Registry) {
  return {
    requests: new Counter({
      name: "rental_sync_http_requests_total",
      help: "Requests answered, by route pattern and status.",
      labelNames: ["method", "route", "status"],
      registers: [registry],
    }),
    duration: new Histogram({
      name: "rental_sync_http_request_duration_seconds",
      help: "Time to answer a request, by route pattern.",
      labelNames: ["method", "route"],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
      registers: [registry],
    }),
  };
}
export type HttpMetrics = ReturnType<typeof httpMetrics>;

/** How a job ended, as counted. */
export type JobEnd = "done" | "retry" | "failed" | "replaced" | "lease-lost" | "given-back";

export function workerMetrics(registry: Registry) {
  return {
    attempts: new Counter({
      name: "rental_sync_sync_attempts_total",
      help: "Calendar reads, by result and failure code (none when it was read).",
      labelNames: ["result", "failure"],
      registers: [registry],
    }),
    attemptSeconds: new Histogram({
      name: "rental_sync_sync_duration_seconds",
      help: "Time for one attempt: read, plan and save.",
      labelNames: ["result"],
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30, 60],
      registers: [registry],
    }),
    claimed: new Counter({
      name: "rental_sync_jobs_claimed_total",
      help: "Jobs this worker took, by kind.",
      labelNames: ["kind"],
      registers: [registry],
    }),
    ended: new Counter({
      name: "rental_sync_jobs_ended_total",
      help: "Jobs this worker let go of, by kind and how.",
      labelNames: ["kind", "end"],
      registers: [registry],
    }),
    releasesOpened: new Counter({
      name: "rental_sync_releases_opened_total",
      help: "Approved releases carried out: nights opened.",
      registers: [registry],
    }),
    reaped: new Counter({
      name: "rental_sync_leases_expired_total",
      help: "Jobs taken back from a worker whose lease ran out.",
      registers: [registry],
    }),
    running: new Gauge({
      name: "rental_sync_jobs_running",
      help: "Jobs this worker is running now.",
      registers: [registry],
    }),
    loopErrors: new Counter({
      name: "rental_sync_worker_errors_total",
      help: "Rounds of the worker's loop that failed, such as when the database is away.",
      labelNames: ["code"],
      registers: [registry],
    }),
  };
}
export type WorkerMetrics = ReturnType<typeof workerMetrics>;
