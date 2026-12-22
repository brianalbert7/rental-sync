/**
 * The one rule every failure test checks: no blocked night opens unless a
 * person approved its exact release. A ledger compares every stored night
 * before and after, rather than trusting what the service says it did.
 */

import { type ExternalBlock, nightsOf } from "rental-sync";

/** Every night a source holds, as "YYYY-MM-DD", whatever block holds it. */
export function heldNights(blocks: readonly ExternalBlock[]): Set<string> {
  const nights = new Set<string>();
  for (const block of blocks) {
    for (const range of block.ranges) for (const night of nightsOf(range)) nights.add(night);
  }
  return nights;
}

/** The nights held before that are not held now: opened. */
export function openedNights(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...before].filter((night) => !after.has(night)).sort();
}

/** Every night of every waiting release, as "YYYY-MM-DD". */
export function waitingNights(blocks: readonly ExternalBlock[]): Set<string> {
  const nights = new Set<string>();
  for (const block of blocks) {
    for (const range of block.pendingRelease?.ranges ?? []) {
      for (const night of nightsOf(range)) nights.add(night);
    }
  }
  return nights;
}
