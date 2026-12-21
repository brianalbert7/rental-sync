/**
 * One check for accidental exposure, used wherever text could leave the
 * service: responses, errors, logs, metrics, database contents. It looks for
 * each secret whole, and for the parts of a link that identify it alone.
 */

import { expect } from "vitest";

export function secretsOfLink(link: string): string[] {
  const url = new URL(link);
  const parts = url.pathname.split("/").filter((part) => part.length >= 6);
  return [link, url.host + url.pathname, ...parts, ...url.searchParams.values()];
}

export function expectNothingSensitive(text: string, secrets: readonly string[]) {
  const found = secrets.filter((secret) => secret.length > 0 && text.includes(secret));
  // Says which one, by position only: the test output must not show it either.
  expect(found.map((secret) => `secret #${secrets.indexOf(secret)}`)).toEqual([]);
}
