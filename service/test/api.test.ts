/** The REST API, end to end, on a real Postgres. */

import { describe, expect, it } from "vitest";
import { type Api, LINK, newSource, startApi } from "./support/api.js";
import { A, attempt, B, calendar, planFor, stay } from "./support/contract.js";
import { expectNothingSensitive, secretsOfLink } from "./support/exposure.js";

const SOURCES = "/v1/properties/beach/sources";
const AIRBNB = `${SOURCES}/airbnb`;

/** A UID shaped like the ones that name a guest, and a summary that does. */
const GUEST_UID = "jane.guest-4821@bookings.example.com";
const GUEST = stay(GUEST_UID, "2027-08-01", "2027-08-05", "SUMMARY:Jane Guest (4821)");

async function withSource(api: Api, name = "airbnb", more: Record<string, unknown> = {}) {
  const response = await api.call("POST", SOURCES, { body: newSource(name, more) });
  expect(response.statusCode).toBe(201);
  return response.json();
}

/** Saves what a sync of `text` would, as the worker will in milestone 3. */
async function synced(api: Api, sourceId: string, text: string) {
  const { blocks, revision } = await api.store.load(sourceId);
  expect(await api.store.commit(planFor(blocks, text, sourceId), revision)).toBe(true);
}

describe("authentication", () => {
  it("refuses every /v1 route without a valid token, with a problem document", async () => {
    const api = await startApi();
    const cases: [string, string | null][] = [
      ["none", null],
      ["unknown", `rsk_${"A".repeat(43)}`],
      ["malformed", "not-a-token"],
      ["a hash instead of the token", "0".repeat(64)],
    ];
    for (const [, as] of cases) {
      for (const [method, url] of [
        ["GET", "/v1/sources"],
        ["POST", SOURCES],
        ["GET", "/v1/sync-requests/00000000-0000-4000-8000-000000000000"],
        ["GET", "/v1/properties/beach/availability?from=2027-06-01&to=2027-07-01"],
      ] as const) {
        const response = await api.call(method, url, method === "POST" ? { as, body: {} } : { as });
        expect(response.statusCode, `${method} ${url}`).toBe(401);
        expect(response.headers["content-type"]).toContain("application/problem+json");
        expect(response.headers["www-authenticate"]).toBe('Bearer realm="rental-sync"');
        expect(response.json()).toEqual({
          type: "about:blank",
          status: 401,
          code: "unauthorized",
          title: "A valid API token is needed.",
        });
      }
    }
    // Nothing was created by the refused POSTs.
    const { rows } = await api.pool.query("select count(*)::int as n from sources");
    expect(rows[0].n).toBe(0);
  });

  it("accepts every listed token, so one can be replaced without downtime", async () => {
    const api = await startApi();
    expect((await api.call("GET", "/v1/sources")).statusCode).toBe(200);
    expect((await api.call("GET", "/v1/sources", { as: api.other })).statusCode).toBe(200);
    // The scheme is case-sensitive here, and a second word is not part of a token.
    const lower = await api.call("GET", "/v1/sources", {
      as: null,
      headers: { authorization: `bearer ${api.token}` },
    });
    expect(lower.statusCode).toBe(401);
  });

  it("leaves health, readiness and the documentation open, for probes and people", async () => {
    const api = await startApi();
    expect((await api.call("GET", "/healthz", { as: null })).json()).toEqual({ status: "ok" });
    expect((await api.call("GET", "/readyz", { as: null })).json()).toEqual({ status: "ok" });
    expect((await api.call("GET", "/openapi.json", { as: null })).statusCode).toBe(200);
    const docs = await api.call("GET", "/docs/", { as: null });
    expect(docs.statusCode).toBe(200);
    expect(docs.body).toContain("swagger");
  });

  it("is not ready once the database is gone, and says nothing about why", async () => {
    const api = await startApi();
    await api.pool.end();
    const response = await api.call("GET", "/readyz", { as: null });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      type: "about:blank",
      status: 503,
      code: "not-ready",
      title: "The database is not ready.",
    });
    expect((await api.call("GET", "/healthz", { as: null })).statusCode).toBe(200);
  });
});

describe("sources", () => {
  it("adds a source, with its link stored but never returned", async () => {
    const api = await startApi();
    const response = await api.call("POST", SOURCES, { body: newSource() });
    expect(response.statusCode).toBe(201);
    expect(response.headers.location).toBe(AIRBNB);
    expect(response.json()).toEqual({
      id: "beach/airbnb",
      propertyId: "beach",
      name: "airbnb",
      timeZone: "America/New_York",
      everyMinutes: 60,
      enabled: true,
      copiesImports: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
    const detail = await api.call("GET", AIRBNB);
    expect(detail.json()).toEqual({
      source: response.json(),
      status: {
        freshness: "never-read",
        lastAttemptAt: null,
        lastCompleteAt: null,
        nextAttemptAt: null,
        consecutiveFailures: 0,
        blocks: 0,
        awaitingApproval: 0,
      },
    });
    expectNothingSensitive(api.sent.join("\n"), secretsOfLink(newSource().link));
  });

  it("refuses a second source with the same name", async () => {
    const api = await startApi();
    await withSource(api);
    const again = await api.call("POST", SOURCES, { body: newSource() });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "source-exists" });
  });

  it.each([
    ["a link to this machine", { link: "https://localhost/feed" }],
    ["a link to a private name", { link: "https://calendar.corp/feed" }],
    ["a link with a password", { link: "https://user:pw@calendar.example.com/feed" }],
    ["a plain http link", { link: "http://calendar.example.com/feed" }],
    ["an IP address", { link: "https://10.0.0.8/feed" }],
    ["a cloud metadata address", { link: "https://169.254.169.254/latest/meta-data" }],
    ["a port", { link: "https://calendar.example.com:8443/feed" }],
  ])("refuses %s, without repeating it", async (_, change) => {
    const api = await startApi();
    const response = await api.call("POST", SOURCES, { body: newSource("vrbo", change) });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      type: "about:blank",
      status: 400,
      code: "invalid-link",
      title: "The calendar link is not a public https address.",
    });
    expect(response.body).not.toContain(change.link);
  });

  it("checks every field and names each problem, but never its value", async () => {
    const api = await startApi();
    const secret = "https://calendar.example.com/s3cr3t-in-a-wrong-field";
    const response = await api.call("POST", SOURCES, {
      body: {
        name: "Bad Name!",
        // Not 7: query strings need numbers turned to text, and that applies to bodies too.
        timeZone: { zone: "x" },
        everyMinutes: 5,
        enabled: "yes",
        linkk: secret,
      },
    });
    expect(response.statusCode).toBe(400);
    const problem = response.json();
    expect(problem).toMatchObject({ status: 400, code: "invalid-request" });
    const fields = problem.errors.map((error: { field: string }) => error.field).sort();
    expect(fields).toEqual(
      expect.arrayContaining([
        "body/name",
        "body/timeZone",
        "body/everyMinutes",
        "body/enabled",
        "body/link",
        "body",
      ]),
    );
    expect(response.body).not.toContain("s3cr3t");
    // An unknown field's name came from the request: it is not repeated either.
    expect(response.body).not.toContain("linkk");
  });

  it.each([
    ["null for a yes-or-no", { enabled: null }, "body/enabled"],
    ["text for a number", { everyMinutes: "60" }, "body/everyMinutes"],
    ["a number for text", { timeZone: 123 }, "body/timeZone"],
  ])("takes a body's types as they are, never converting them: %s", async (_, change, field) => {
    const api = await startApi();
    await withSource(api);
    const response = await api.call("PATCH", AIRBNB, { body: change });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors.map((e: { field: string }) => e.field)).toContain(field);
    expect((await api.call("GET", AIRBNB)).json().source.enabled).toBe(true);
  });

  it("starts a removed and re-added source afresh, without the old calendar's history", async () => {
    const api = await startApi();
    await withSource(api);
    await api.store.record(attempt("2027-06-01T11:30:00.000Z", { sourceId: "beach/airbnb" }));
    expect((await api.call("GET", AIRBNB)).json().status.freshness).toBe("current");
    await api.call("PATCH", AIRBNB, { body: { enabled: false } });
    expect((await api.call("DELETE", AIRBNB)).statusCode).toBe(204);
    await withSource(api);
    expect((await api.call("GET", AIRBNB)).json().status).toMatchObject({
      freshness: "never-read",
      lastAttemptAt: null,
    });
    expect((await api.call("GET", `${AIRBNB}/attempts`)).json().items).toEqual([]);
    const availability = await api.call(
      "GET",
      "/v1/properties/beach/availability?from=2027-06-01&to=2027-07-01",
    );
    expect(availability.json().allCurrent).toBe(false);
  });

  it.each([
    ["an unknown time zone", { timeZone: "Mars/Olympus" }, "invalid-time-zone"],
    ["a bad property", { propertyId: "Beach House" }, "invalid-request"],
  ])("refuses %s", async (_, change, code) => {
    const api = await startApi();
    const url =
      "propertyId" in change
        ? `/v1/properties/${encodeURIComponent(change.propertyId)}/sources`
        : SOURCES;
    const body = "propertyId" in change ? newSource() : newSource("airbnb", change);
    const response = await api.call("POST", url, { body });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe(code);
  });

  it("changes a source, and re-encrypts a new link", async () => {
    const api = await startApi();
    await withSource(api);
    const before = await api.pool.query("select link_ciphertext from sources");
    const changed = await api.call("PATCH", AIRBNB, {
      body: { everyMinutes: 30, enabled: false, link: `${LINK}&v=2` },
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.json()).toMatchObject({ everyMinutes: 30, enabled: false });
    expect(changed.json()).not.toHaveProperty("link");
    const after = await api.pool.query("select link_ciphertext from sources");
    expect(after.rows[0].link_ciphertext).not.toEqual(before.rows[0].link_ciphertext);
    expect((await api.call("PATCH", AIRBNB, { body: {} })).statusCode).toBe(400);
    expect(
      (await api.call("PATCH", `${SOURCES}/vrbo`, { body: { enabled: true } })).statusCode,
    ).toBe(404);
    const bad = await api.call("PATCH", AIRBNB, { body: { link: "https://localhost/x" } });
    expect(bad.json().code).toBe("invalid-link");
  });

  it("removes only a disabled source that holds no nights, so no night opens by accident", async () => {
    const api = await startApi();
    await withSource(api);
    await synced(api, "beach/airbnb", calendar(A));
    const enabled = await api.call("DELETE", AIRBNB);
    expect(enabled.statusCode).toBe(409);
    expect(enabled.json().code).toBe("source-enabled");
    await api.call("PATCH", AIRBNB, { body: { enabled: false } });
    const holding = await api.call("DELETE", AIRBNB);
    expect(holding.statusCode).toBe(409);
    expect(holding.json().code).toBe("source-holds-nights");
    await api.pool.query("delete from blocks");
    const removed = await api.call("DELETE", AIRBNB);
    expect(removed.statusCode).toBe(204);
    expect(removed.body).toBe("");
    expect((await api.call("GET", AIRBNB)).statusCode).toBe(404);
    expect((await api.call("DELETE", AIRBNB)).statusCode).toBe(404);
  });

  it("lists sources a page at a time, filtered, and stays stable while sources are added", async () => {
    const api = await startApi();
    for (const name of ["e", "a", "c", "b", "d"]) await withSource(api, name);
    await api.call("POST", "/v1/properties/cabin/sources", { body: newSource("a") });
    await api.call("PATCH", `${SOURCES}/c`, { body: { enabled: false } });

    const first = (await api.call("GET", "/v1/sources?propertyId=beach&limit=2")).json();
    expect(first.items.map((s: { id: string }) => s.id)).toEqual(["beach/a", "beach/b"]);
    // Added before the cursor: does not shift the next page.
    await withSource(api, "aa");
    const second = (
      await api.call("GET", `/v1/sources?propertyId=beach&limit=2&cursor=${first.nextCursor}`)
    ).json();
    expect(second.items.map((s: { id: string }) => s.id)).toEqual(["beach/c", "beach/d"]);
    const third = (
      await api.call("GET", `/v1/sources?propertyId=beach&limit=2&cursor=${second.nextCursor}`)
    ).json();
    expect(third).toMatchObject({ items: [{ id: "beach/e" }], nextCursor: null });

    const disabled = (await api.call("GET", "/v1/sources?enabled=false")).json();
    expect(disabled.items.map((s: { id: string }) => s.id)).toEqual(["beach/c"]);
    const all = (await api.call("GET", "/v1/sources")).json();
    expect(all.items).toHaveLength(7);
  });

  it.each([
    ["a cursor this API did not give", "cursor=not-ours"],
    ["a cursor of the wrong kind", `cursor=${Buffer.from("{}").toString("base64url")}`],
    ["a limit too large", "limit=201"],
    ["a limit of zero", "limit=0"],
    ["an unknown filter", "colour=blue"],
  ])("refuses %s", async (_, query) => {
    const api = await startApi();
    const response = await api.call("GET", `/v1/sources?${query}`);
    expect(response.statusCode).toBe(400);
  });
});

describe("idempotency keys", () => {
  it("replays the first answer to a retry, and does the work once", async () => {
    const api = await startApi();
    const first = await api.call("POST", SOURCES, { body: newSource(), key: "create-airbnb-1" });
    const retry = await api.call("POST", SOURCES, { body: newSource(), key: "create-airbnb-1" });
    expect(first.statusCode).toBe(201);
    expect(retry.statusCode).toBe(201);
    expect(retry.json()).toEqual(first.json());
    expect(retry.headers.location).toBe(first.headers.location);
    expect(retry.headers["idempotent-replayed"]).toBe("true");
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    // Without the key, the same request is a second request.
    expect((await api.call("POST", SOURCES, { body: newSource() })).statusCode).toBe(409);
  });

  it("does the work once when the same request arrives many times at once", async () => {
    const api = await startApi();
    await withSource(api);
    const responses = await Promise.all(
      Array.from({ length: 12 }, () =>
        api.call("POST", `${AIRBNB}/sync-requests`, { key: "sync-now-42" }),
      ),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array(12).fill(202));
    expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
    expect(responses.filter((r) => r.headers["idempotent-replayed"] !== "true")).toHaveLength(1);
    const { rows } = await api.pool.query("select count(*)::int as n from sync_requests");
    expect(rows[0].n).toBe(1);
  });

  it("refuses the same key for a different request", async () => {
    const api = await startApi();
    await api.call("POST", SOURCES, { body: newSource(), key: "k-1" });
    const otherBody = await api.call("POST", SOURCES, { body: newSource("vrbo"), key: "k-1" });
    expect(otherBody.statusCode).toBe(422);
    expect(otherBody.json().code).toBe("idempotency-key-reused");
    const otherPath = await api.call("POST", "/v1/properties/cabin/sources", {
      body: newSource(),
      key: "k-1",
    });
    expect(otherPath.statusCode).toBe(422);
  });

  it("treats the same fields in another order as the same request", async () => {
    const api = await startApi();
    const { name, timeZone, link } = newSource();
    await api.call("POST", SOURCES, { body: { name, timeZone, link }, key: "order" });
    const reordered = await api.call("POST", SOURCES, {
      body: { link, name, timeZone },
      key: "order",
    });
    expect(reordered.statusCode).toBe(201);
    expect(reordered.headers["idempotent-replayed"]).toBe("true");
  });

  it("stores a keyed fingerprint of the body, so a guessed link cannot be confirmed", async () => {
    const api = await startApi();
    const body = newSource();
    await api.call("POST", SOURCES, { body, key: "fp" });
    const { rows } = await api.pool.query("select body_sha256 from idempotency_keys");
    const { createHash } = await import("node:crypto");
    const plain = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(rows[0].body_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].body_sha256).not.toBe(plain(JSON.stringify(body)));
  });

  it("does not stall or deadlock when many requests reuse expired keys at once", async () => {
    const api = await startApi();
    await withSource(api);
    const { hashToken } = await import("../src/api/tokens.js");
    const credential = hashToken(api.token);
    for (let i = 0; i < 10; i++) {
      await api.pool.query(
        `insert into idempotency_keys (credential, key, method, path, body_sha256, status, created_at)
         values ($1, $2, 'POST', '/x', 'x', 202, now() - interval '2 days')`,
        [credential, `expired-${i}`],
      );
    }
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        api.call("POST", `${AIRBNB}/sync-requests`, { key: `expired-${9 - i}` }),
      ),
    );
    expect(responses.map((r) => r.statusCode)).toEqual(Array(10).fill(202));
    const { rows } = await api.pool.query(
      "select count(*)::int as n from idempotency_keys where created_at < now() - interval '1 day'",
    );
    expect(rows[0].n).toBe(0);
  });

  it("keeps each client's keys apart", async () => {
    const api = await startApi();
    const mine = await api.call("POST", SOURCES, { body: newSource(), key: "shared-key" });
    const theirs = await api.call("POST", SOURCES, {
      body: newSource("vrbo"),
      key: "shared-key",
      as: api.other,
    });
    expect(mine.statusCode).toBe(201);
    expect(theirs.statusCode).toBe(201);
    expect(theirs.json().id).toBe("beach/vrbo");
  });

  it("stores nothing for a request that failed, so it can be fixed and retried", async () => {
    const api = await startApi();
    const bad = await api.call("POST", SOURCES, {
      body: newSource("airbnb", { timeZone: "Mars/Olympus" }),
      key: "retry-me",
    });
    expect(bad.statusCode).toBe(400);
    const { rows } = await api.pool.query("select count(*)::int as n from idempotency_keys");
    expect(rows[0].n).toBe(0);
    // A different body is fine: the failed one left no record.
    expect(
      (await api.call("POST", SOURCES, { body: newSource(), key: "retry-me" })).statusCode,
    ).toBe(201);
  });

  it("stores the answer but never the request, which holds the link", async () => {
    const api = await startApi();
    await api.call("POST", SOURCES, { body: newSource(), key: "k-2" });
    const { rows } = await api.pool.query("select * from idempotency_keys");
    expect(rows).toHaveLength(1);
    expectNothingSensitive(JSON.stringify(rows), secretsOfLink(newSource().link));
    expectNothingSensitive(JSON.stringify(rows), [api.token]);
  });

  it("forgets keys after 24 hours", async () => {
    const api = await startApi();
    await api.call("POST", SOURCES, { body: newSource(), key: "old" });
    await api.pool.query("update idempotency_keys set created_at = now() - interval '25 hours'");
    // The old answer no longer counts, so this is a new request: the source exists.
    const again = await api.call("POST", SOURCES, { body: newSource(), key: "old" });
    expect(again.statusCode).toBe(409);
  });

  it.each([
    ["", "empty"],
    ["a b", "with a space"],
    ["x".repeat(256), "too long"],
    ["é", "not ASCII"],
  ])("refuses a key %#: %s", async (key) => {
    const api = await startApi();
    const response = await api.call("POST", SOURCES, {
      body: newSource(),
      headers: { "idempotency-key": key },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid-idempotency-key");
  });
});

describe("sync requests", () => {
  it("queues one, and returns the same one while it waits", async () => {
    const api = await startApi();
    await withSource(api);
    const first = await api.call("POST", `${AIRBNB}/sync-requests`);
    expect(first.statusCode).toBe(202);
    const request = first.json();
    expect(request).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      sourceId: "beach/airbnb",
      kind: "sync",
      releaseId: null,
      status: "queued",
      origin: "api",
      tries: 0,
      runAfter: expect.any(String),
      createdAt: expect.any(String),
      startedAt: null,
      finishedAt: null,
      outcome: null,
      failures: [],
    });
    expect(first.headers.location).toBe(`/v1/sync-requests/${request.id}`);
    const second = await api.call("POST", `${AIRBNB}/sync-requests`);
    expect(second.json().id).toBe(request.id);
    expect((await api.call("GET", `/v1/sync-requests/${request.id}`)).json()).toEqual(request);

    // Once a worker takes it, asking again queues a new one.
    await api.pool.query(
      `update sync_requests set status = 'running', lease_token = gen_random_uuid(),
         lease_until = now() + interval '1 minute'`,
    );
    const third = await api.call("POST", `${AIRBNB}/sync-requests`);
    expect(third.json().id).not.toBe(request.id);
  });

  it("coalesces requests that arrive at once", async () => {
    const api = await startApi();
    await withSource(api);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => api.call("POST", `${AIRBNB}/sync-requests`)),
    );
    expect(new Set(responses.map((r) => r.json().id)).size).toBe(1);
  });

  it("refuses a disabled or unknown source, and an unknown request", async () => {
    const api = await startApi();
    await withSource(api, "airbnb", { enabled: false });
    const disabled = await api.call("POST", `${AIRBNB}/sync-requests`);
    expect(disabled.statusCode).toBe(409);
    expect(disabled.json().code).toBe("source-disabled");
    expect((await api.call("POST", `${SOURCES}/vrbo/sync-requests`)).statusCode).toBe(404);
    const unknown = await api.call("GET", "/v1/sync-requests/00000000-0000-4000-8000-000000000000");
    expect(unknown.statusCode).toBe(404);
    expect((await api.call("GET", "/v1/sync-requests/not-a-uuid")).statusCode).toBe(400);
  });

  it("lists a source's requests newest first, by status, a page at a time", async () => {
    const api = await startApi();
    await withSource(api);
    for (let i = 0; i < 5; i++) {
      await api.call("POST", `${AIRBNB}/sync-requests`);
      await api.pool.query("update sync_requests set status = 'done' where status = 'queued'");
    }
    await api.call("POST", `${AIRBNB}/sync-requests`);
    const page = (await api.call("GET", `${AIRBNB}/sync-requests?limit=4`)).json();
    expect(page.items).toHaveLength(4);
    expect(page.items[0].status).toBe("queued");
    const rest = (
      await api.call("GET", `${AIRBNB}/sync-requests?limit=4&cursor=${page.nextCursor}`)
    ).json();
    expect(rest.items).toHaveLength(2);
    expect(rest.nextCursor).toBeNull();
    const ids = [...page.items, ...rest.items].map((r: { id: string }) => r.id);
    expect(new Set(ids).size).toBe(6);
    const done = (await api.call("GET", `${AIRBNB}/sync-requests?status=done`)).json();
    expect(done.items).toHaveLength(5);
  });

  it("pages through requests made in the same instant, to the microsecond, without skipping any", async () => {
    const api = await startApi();
    await withSource(api);
    for (let i = 0; i < 5; i++) {
      await api.call("POST", `${AIRBNB}/sync-requests`);
      await api.pool.query("update sync_requests set status = 'done' where status = 'queued'");
    }
    // Three at exactly the same time, two others within the same millisecond:
    // what a cursor with milliseconds only would lose.
    await api.pool.query(
      `update sync_requests set created_at = case
         when id in (select id from sync_requests order by id limit 3)
         then '2027-06-01T10:00:00.000400Z'::timestamptz
         else '2027-06-01T10:00:00.000100Z'::timestamptz
           + (random() * interval '0.0008 seconds') end`,
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? "limit=1" : `limit=1&cursor=${cursor}`;
      const page = (await api.call("GET", `${AIRBNB}/sync-requests?${query}`)).json();
      seen.push(...page.items.map((r: { id: string }) => r.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it.each([
    ["a time Postgres cannot read", { position: "1", id: "00000000-0000-4000-8000-000000000000" }],
    [
      "a time with words",
      { position: "2027-01-01 junk", id: "00000000-0000-4000-8000-000000000000" },
    ],
    ["no id", { position: "2027-06-01T10:00:00.000400Z" }],
  ])("refuses a crafted cursor with 400: %s", async (_, value) => {
    const api = await startApi();
    await withSource(api);
    const cursor = Buffer.from(JSON.stringify(value)).toString("base64url");
    const response = await api.call("GET", `${AIRBNB}/sync-requests?cursor=${cursor}`);
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe("invalid-cursor");
  });
});

describe("blocks and releases", () => {
  it("shows nights held, under IDs that do not reveal the feed's event IDs", async () => {
    const api = await startApi();
    await withSource(api);
    await synced(api, "beach/airbnb", calendar(A, GUEST));
    const blocks = (await api.call("GET", `${AIRBNB}/blocks`)).json();
    expect(blocks.items).toHaveLength(2);
    expect(blocks.items).toContainEqual({
      id: expect.stringMatching(/^blk_[A-Za-z0-9_-]{22}$/),
      nights: [{ start: "2027-08-01", end: "2027-08-05" }],
      waitingForRelease: false,
      suspectedCopy: false,
    });
    expect(JSON.stringify(blocks)).not.toMatch(/jane|4821|bookings/i);
    const detail = (await api.call("GET", AIRBNB)).json();
    expect(detail.status.blocks).toBe(2);
  });

  it("lists a release, and queues its approval only while it is exactly the same", async () => {
    const api = await startApi();
    await withSource(api);
    await synced(api, "beach/airbnb", calendar(A, GUEST));
    // The guest's stay vanished from the feed: its nights wait for a person.
    await synced(api, "beach/airbnb", calendar(A));
    const releases = (await api.call("GET", `${AIRBNB}/releases`)).json();
    expect(releases.items).toEqual([
      {
        id: expect.stringMatching(/^rel_[A-Za-z0-9_-]{22}$/),
        blockId: expect.stringMatching(/^blk_/),
        reason: expect.any(String),
        since: expect.any(String),
        nights: [{ start: "2027-08-01", end: "2027-08-05" }],
        wholeFeedVanished: false,
      },
    ]);
    expect(JSON.stringify(releases)).not.toMatch(/jane|4821|bookings/i);
    const { id } = releases.items[0];

    const approved = await api.call("POST", `${AIRBNB}/releases/${id}/approvals`);
    expect(approved.statusCode).toBe(202);
    expect(approved.json()).toMatchObject({ kind: "approve", releaseId: id, status: "queued" });
    const twice = await api.call("POST", `${AIRBNB}/releases/${id}/approvals`);
    expect(twice.json().id).toBe(approved.json().id);
    // Nothing opened: approving only asks the worker to check again.
    expect((await api.call("GET", `${AIRBNB}/blocks`)).json().items).toHaveLength(2);

    // The stay came back: that release is gone, and an old ID approves nothing.
    await synced(api, "beach/airbnb", calendar(A, GUEST));
    const stale = await api.call("POST", `${AIRBNB}/releases/${id}/approvals`);
    expect(stale.statusCode).toBe(404);
    expect(stale.json().code).toBe("release-not-found");
    const malformed = await api.call("POST", `${AIRBNB}/releases/not-a-release/approvals`);
    expect(malformed.statusCode).toBe(400);
  });
});

describe("sync history", () => {
  it("pages through attempts newest first, filtered by result", async () => {
    const api = await startApi();
    await withSource(api);
    for (let day = 1; day <= 7; day++) {
      await api.store.record(
        attempt(`2027-05-${String(day).padStart(2, "0")}T10:00:00.000Z`, {
          sourceId: "beach/airbnb",
          result: day % 2 ? "complete" : "unavailable",
          failure: day % 2 ? null : { code: "timeout", retryable: true },
        }),
      );
    }
    const page = (await api.call("GET", `${AIRBNB}/attempts?limit=3`)).json();
    expect(page.items.map((a: { finishedAt: string }) => a.finishedAt.slice(8, 10))).toEqual([
      "07",
      "06",
      "05",
    ]);
    expect(page.items[1]).toMatchObject({
      result: "unavailable",
      failure: { code: "timeout", retryable: true },
    });
    expect(page.items[0]).not.toHaveProperty("sourceId");
    const next = (
      await api.call("GET", `${AIRBNB}/attempts?limit=3&cursor=${page.nextCursor}`)
    ).json();
    expect(next.items.map((a: { finishedAt: string }) => a.finishedAt.slice(8, 10))).toEqual([
      "04",
      "03",
      "02",
    ]);
    const failed = (await api.call("GET", `${AIRBNB}/attempts?result=unavailable`)).json();
    expect(failed.items).toHaveLength(3);
    const bad = await api.call(
      "GET",
      `${AIRBNB}/attempts?cursor=${Buffer.from('"x"').toString("base64url")}`,
    );
    expect(bad.statusCode).toBe(400);
  });

  // Found by the Docker lab: the IDs are sent as text, and sorting by the text
  // put attempt 9 before attempt 12, so the newest was missing from the top.
  it("stays newest first once IDs reach two digits", async () => {
    const api = await startApi();
    await withSource(api);
    for (let day = 1; day <= 12; day++) {
      await api.store.record(
        attempt(`2027-05-${String(day).padStart(2, "0")}T10:00:00.000Z`, {
          sourceId: "beach/airbnb",
        }),
      );
    }
    const days: string[] = [];
    let cursor = "";
    do {
      const page = (await api.call("GET", `${AIRBNB}/attempts?limit=5${cursor}`)).json();
      days.push(...page.items.map((a: { finishedAt: string }) => a.finishedAt.slice(8, 10)));
      cursor = page.nextCursor ? `&cursor=${page.nextCursor}` : "";
    } while (cursor);
    expect(days).toEqual(Array.from({ length: 12 }, (_, i) => String(12 - i).padStart(2, "0")));
  });
});

describe("availability and conflicts", () => {
  it("joins every source's nights, clipped to the window, and says how far to trust them", async () => {
    const api = await startApi();
    await withSource(api, "airbnb");
    await withSource(api, "vrbo");
    await synced(api, "beach/airbnb", calendar(A));
    await synced(api, "beach/vrbo", calendar(B));
    await api.store.record(attempt("2027-06-01T11:30:00.000Z", { sourceId: "beach/airbnb" }));

    const response = await api.call(
      "GET",
      "/v1/properties/beach/availability?from=2027-06-12&to=2027-07-03",
    );
    expect(response.json()).toEqual({
      propertyId: "beach",
      from: "2027-06-12",
      to: "2027-07-03",
      unavailable: [
        { start: "2027-06-12", end: "2027-06-15" },
        { start: "2027-07-01", end: "2027-07-03" },
      ],
      sources: [
        { id: "beach/airbnb", freshness: "current" },
        { id: "beach/vrbo", freshness: "never-read" },
      ],
      allCurrent: false,
    });
  });

  it("knows nothing of a property without sources, and says so", async () => {
    const api = await startApi();
    const response = await api.call(
      "GET",
      "/v1/properties/empty/availability?from=2027-06-01&to=2027-06-02",
    );
    expect(response.json()).toMatchObject({ unavailable: [], sources: [], allCurrent: false });
  });

  it.each([
    ["a day that does not exist", "from=2027-02-30&to=2027-03-02", "invalid-date"],
    ["an end before the start", "from=2027-06-10&to=2027-06-01", "invalid-window"],
    ["an empty window", "from=2027-06-10&to=2027-06-10", "invalid-window"],
    ["more than two years", "from=2027-01-01&to=2029-01-03", "invalid-window"],
    ["a missing end", "from=2027-06-10", "invalid-request"],
  ])("refuses %s", async (_, query, code) => {
    const api = await startApi();
    const response = await api.call("GET", `/v1/properties/beach/availability?${query}`);
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe(code);
  });

  it("reports nights two calendars both hold, naming no guest", async () => {
    const api = await startApi();
    await withSource(api, "airbnb");
    await withSource(api, "vrbo");
    await synced(api, "beach/airbnb", calendar(GUEST));
    await synced(api, "beach/vrbo", calendar(stay("other", "2027-08-03", "2027-08-07")));
    const conflicts = (await api.call("GET", "/v1/properties/beach/conflicts")).json();
    expect(conflicts.items).toEqual([
      {
        nights: [{ start: "2027-08-03", end: "2027-08-05" }],
        a: { sourceId: "beach/airbnb", blockId: expect.stringMatching(/^blk_/) },
        b: { sourceId: "beach/vrbo", blockId: expect.stringMatching(/^blk_/) },
        sameNights: false,
        likelyCopy: false,
        text: expect.any(String),
      },
    ]);
    expect(JSON.stringify(conflicts)).not.toMatch(/jane|4821|bookings|"other"/i);
    const blocks = (await api.call("GET", `${AIRBNB}/blocks`)).json();
    expect(blocks.items[0].id).toBe(conflicts.items[0].a.blockId);
  });
});

describe("errors", () => {
  it("answers malformed and oversized bodies without repeating them", async () => {
    const api = await startApi();
    const secret = "https://calendar.example.com/s3cr3t-in-broken-json";
    const broken = await api.call("POST", SOURCES, {
      body: `{"link": "${secret}"`,
      headers: { "content-type": "application/json" },
    });
    expect(broken.statusCode).toBe(400);
    expect(broken.json()).toMatchObject({ code: "invalid-json" });
    expect(broken.body).not.toContain("s3cr3t");

    const large = await api.call("POST", SOURCES, {
      body: { ...newSource(), padding: "x".repeat(20_000) },
    });
    expect(large.statusCode).toBe(413);
    expect(large.json().code).toBe("body-too-large");

    const text = await api.call("POST", SOURCES, {
      body: secret,
      headers: { "content-type": "text/plain" },
    });
    expect(text.statusCode).toBe(415);
    expect(text.body).not.toContain("s3cr3t");
  });

  it("answers an unknown route with a problem document", async () => {
    const api = await startApi();
    const response = await api.call("GET", "/v1/nothing/here?link=https://x.example.com/s3cr3t");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "no-such-route" });
    expect(response.body).not.toContain("s3cr3t");
  });

  it("hides the cause of a server error from the client, and logs only its class", async () => {
    const api = await startApi();
    await withSource(api);
    await api.pool.end();
    const response = await api.call("GET", AIRBNB);
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      type: "about:blank",
      status: 500,
      code: "internal",
      title: "Something went wrong.",
    });
    expect(api.logs()).toContain('"msg":"request failed"');
    expect(api.logs()).not.toMatch(/stack|Cannot use a pool/);
  });
});

describe("logs", () => {
  it("record each request by its route, never its URL, headers or body", async () => {
    const api = await startApi();
    await api.call("POST", SOURCES, { body: newSource(), key: "log-key-123" });
    await api.call("GET", `${AIRBNB}?x=1`);
    await api.call("GET", "/v1/sources", { as: null });
    const lines = api
      .logs()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const requests = lines.filter((line) => line.msg === "request");
    expect(requests.map((line) => [line.method, line.route, line.status])).toEqual([
      ["POST", "/v1/properties/:propertyId/sources", 201],
      ["GET", "/v1/properties/:propertyId/sources/:name", 200],
      ["GET", "/v1/sources", 401],
    ]);
    expect(requests[0]).toEqual({
      level: "info",
      time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      service: "rental-sync-service",
      component: "api",
      version: expect.any(String),
      event: "request",
      request: expect.any(String),
      method: "POST",
      route: "/v1/properties/:propertyId/sources",
      status: 201,
      ms: expect.any(Number),
      msg: "request",
    });
    expectNothingSensitive(api.logs(), [
      ...secretsOfLink(newSource().link),
      api.token,
      "log-key-123",
      "beach",
      "x=1",
    ]);
  });
});

describe("nothing sensitive leaves the service", () => {
  it("in any response, header or log line of a busy session", async () => {
    const api = await startApi();
    const link = newSource().link;
    await api.call("POST", SOURCES, { body: newSource(), key: "busy-1" });
    await api.call("POST", SOURCES, { body: newSource(), key: "busy-1" });
    await api.call("POST", SOURCES, { body: newSource() });
    await api.call("PATCH", AIRBNB, { body: { link } });
    await api.call("PATCH", AIRBNB, { body: { link: link.replace("https", "http") } });
    await synced(api, "beach/airbnb", calendar(A, GUEST));
    await synced(api, "beach/airbnb", calendar(A));
    for (const url of [
      "/v1/sources",
      AIRBNB,
      `${AIRBNB}/blocks`,
      `${AIRBNB}/releases`,
      `${AIRBNB}/attempts`,
      `${AIRBNB}/sync-requests`,
      "/v1/properties/beach/availability?from=2027-06-01&to=2028-06-01",
      "/v1/properties/beach/conflicts",
      "/openapi.json",
    ]) {
      expect((await api.call("GET", url)).statusCode, url).toBe(200);
    }
    const everything = `${api.sent.join("\n")}\n${api.logs()}`;
    expectNothingSensitive(everything, [
      ...secretsOfLink(link),
      api.token,
      api.other,
      GUEST_UID,
      "Jane Guest",
    ]);
  });
});
