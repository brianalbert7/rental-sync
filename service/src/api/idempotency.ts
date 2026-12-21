/**
 * `Idempotency-Key`: a client that is unsure whether a request arrived (a
 * timeout, a dropped connection) sends it again with the same key, and gets
 * the first answer back instead of a second change.
 *
 * The work and the stored answer are one transaction, so there is no moment
 * where the work is done but the answer is not stored. Two requests with the
 * same key at once: the second waits for the first's insert to commit, then
 * replays its answer. A failed request stores nothing, so it can be retried.
 * The same key with another method, path or body is refused, since that is a
 * client bug that would otherwise return the wrong answer. Keys last 24 hours.
 */

import { createHmac } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { inTransaction } from "../db/queryable.js";
import { ApiError } from "./problems.js";

export interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface Replayable extends Answer {
  readonly replayed: boolean;
}

const KEY = /^[\x21-\x7e]{1,255}$/;

/**
 * The same JSON whatever the order of its keys, so a retry that sends the
 * fields in another order is still the same request.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export async function idempotent(
  pool: Pool,
  request: FastifyRequest,
  credential: string,
  /**
   * Keys the body's fingerprint. An HMAC, not a plain hash: the body holds a
   * link, and anyone reading the table could otherwise confirm a guessed one.
   */
  fingerprintKey: Buffer,
  work: (db: PoolClient) => Promise<Answer>,
): Promise<Replayable> {
  const header = request.headers["idempotency-key"];
  if (header === undefined) {
    return { ...(await inTransaction(pool, work)), replayed: false };
  }
  if (typeof header !== "string" || !KEY.test(header)) {
    throw new ApiError(
      400,
      "invalid-idempotency-key",
      "Idempotency-Key must be 1 to 255 visible ASCII characters.",
    );
  }
  const fingerprint = {
    method: request.method,
    path: request.url.split("?")[0] ?? "",
    body: createHmac("sha256", fingerprintKey).update(canonical(request.body)).digest("hex"),
  };
  return inTransaction(pool, async (db) => {
    // An expired answer for this key no longer counts.
    await db.query(
      `delete from idempotency_keys
       where credential = $1 and key = $2 and created_at < now() - interval '24 hours'`,
      [credential, header],
    );
    const claimed = await db.query(
      `insert into idempotency_keys (credential, key, method, path, body_sha256, status)
       values ($1, $2, $3, $4, $5, 0) on conflict do nothing returning key`,
      [credential, header, fingerprint.method, fingerprint.path, fingerprint.body],
    );
    if (claimed.rowCount === 1) {
      const answer = await work(db);
      await db.query(
        "update idempotency_keys set status = $3, response = $4 where credential = $1 and key = $2",
        [credential, header, answer.status, JSON.stringify(answer)],
      );
      // Old keys of anyone, a few at a time, so the table stays small. Rows
      // another request has locked are skipped, so two clean-ups never wait
      // for each other, or deadlock.
      await db.query(
        `delete from idempotency_keys where ctid in (
           select ctid from idempotency_keys
           where created_at < now() - interval '24 hours'
           limit 100 for update skip locked)`,
      );
      return { ...answer, replayed: false };
    }
    const { rows } = await db.query<{
      method: string;
      path: string;
      body_sha256: string;
      response: Answer;
    }>(
      "select method, path, body_sha256, response from idempotency_keys where credential = $1 and key = $2",
      [credential, header],
    );
    const stored = rows[0];
    if (
      !stored ||
      stored.method !== fingerprint.method ||
      stored.path !== fingerprint.path ||
      stored.body_sha256 !== fingerprint.body
    ) {
      throw new ApiError(
        422,
        "idempotency-key-reused",
        "This Idempotency-Key was used for a different request.",
      );
    }
    return { ...stored.response, replayed: true };
  });
}
