/**
 * Waiting on the database with a limit the client enforces.
 *
 * Postgres's `statement_timeout` is enforced by the server, so it does nothing
 * when the network stalls (packets dropped, not refused) or no connection can
 * be had: a query can then wait for minutes, until TCP gives up. Probes,
 * metrics and a worker's loop must answer sooner than that.
 */

export class TimedOut extends Error {
  override readonly name = "TimedOut";
  readonly code = "timed-out";
}

/** Rejects with `TimedOut` after `ms`. The work itself goes on: a promise cannot be stopped. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut()), Math.max(0, ms));
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * `work`, at most one at a time, each caller waiting at most `ms`. A caller
 * that comes while one is running shares it. One still running past its limit,
 * stuck on a stalled connection, is not started again until it ends: each new
 * start would hold another connection, and the pool would run dry.
 */
export function bounded<T>(work: () => Promise<T>, ms: number): () => Promise<T> {
  let running: { at: number; promise: Promise<T> } | null = null;
  return () => {
    if (!running) {
      const promise = work();
      const entry = { at: Date.now(), promise };
      running = entry;
      void promise
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (running === entry) running = null;
        });
    }
    return withTimeout(running.promise, running.at + ms - Date.now());
  };
}
