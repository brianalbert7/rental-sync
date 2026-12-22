/**
 * A small, plain timer for the benchmarks: warm up, then run a function
 * repeatedly for a set time and report the median and the 95th percentile.
 * Plain on purpose: it is short enough to read, and does not depend on a test
 * runner's experimental benchmark API.
 */

export interface Timing {
  readonly runs: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly perSecond: number;
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[at] as number;
}

export function time(
  work: () => unknown,
  { warmupMs = 300, forMs = 1_500, minRuns = 10 } = {},
): Timing {
  const warmUntil = performance.now() + warmupMs;
  while (performance.now() < warmUntil) work();
  const samples: number[] = [];
  const until = performance.now() + forMs;
  while (performance.now() < until || samples.length < minRuns) {
    const start = performance.now();
    work();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const median = percentile(samples, 50);
  return {
    runs: samples.length,
    medianMs: round(median),
    p95Ms: round(percentile(samples, 95)),
    perSecond: Math.round(1_000 / median),
  };
}

export const round = (n: number, places = 3) => Math.round(n * 10 ** places) / 10 ** places;
