/**
 * `docker compose run --rm demo <command>`: drives the lab through the
 * service's public API, the way a client would, and prints what it sees.
 *
 *   seed [--stay]   Adds the made-up properties' calendars and reads them once;
 *                   with --stay, then idles, for Compose's health check
 *   scenarios       Lists the scenarios
 *   <scenario>      Applies one on the made-up booking site, reads every calendar, shows the result
 *   show            Shows availability, conflicts, waiting releases and freshness
 *   approve         Approves every waiting release (the person's step)
 *   reset           Puts the booking site back as it started, reads every calendar
 *   token           Prints the lab's API token, for the Authorize button at /docs
 */

import { readFileSync, writeFileSync } from "node:fs";
import { LISTINGS } from "./booking-site.js";

const api = process.env.LAB_API_URL ?? "http://api:3000";
const site = process.env.LAB_SITE_ADMIN_URL ?? "http://bookings:8080";
const host = process.env.LAB_CALENDAR_HOST ?? "bookings.example";
const tokenFile = process.env.LAB_TOKEN_FILE ?? "/lab-client/api-token";

/** Each listing as a property and a source name: beach-house-airbnb is beach-house/airbnb. */
export const SOURCES = LISTINGS.map((listing) => {
  const [, property = "", name = ""] = /^(.+)-([a-z]+)$/.exec(listing) ?? [];
  return { listing, property, name, link: `https://${host}/feeds/${listing}.ics` };
});
const PROPERTIES = [...new Set(SOURCES.map((source) => source.property))];

class Failed extends Error {}

const token = () => readFileSync(tokenFile, "utf8").trim();

async function call(method: string, path: string, body?: unknown, ok = [200, 201, 202]) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token()}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!ok.includes(response.status)) {
    throw new Failed(`${method} ${path}: ${response.status} ${String(answer.title ?? "")}`);
  }
  return { status: response.status, body: answer };
}

async function siteCall(method: string, path: string) {
  const response = await fetch(`${site}${path}`, { method, signal: AbortSignal.timeout(5_000) });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Failed(`${path}: ${String(body.error ?? response.status)}`);
  return body;
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function waitForApi() {
  for (let tries = 0; ; tries += 1) {
    try {
      await call("GET", "/v1/status");
      return;
    } catch (error) {
      if (tries >= 60) throw error;
      await sleep(1_000);
    }
  }
}

/** Waits for each request to end, as a client would, by asking about it. */
async function waitFor(ids: readonly string[], timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  const ended = new Map<string, string>();
  while (ended.size < ids.length) {
    if (Date.now() > until) throw new Failed("The worker did not finish in time. Is it running?");
    for (const id of ids.filter((id) => !ended.has(id))) {
      const { body } = await call("GET", `/v1/sync-requests/${id}`);
      if (body.status === "done" || body.status === "failed") ended.set(id, String(body.status));
    }
    if (ended.size < ids.length) await sleep(500);
  }
  return ended;
}

async function syncAll() {
  const ids: string[] = [];
  for (const source of SOURCES) {
    const { body } = await call(
      "POST",
      `/v1/properties/${source.property}/sources/${source.name}/sync-requests`,
    );
    ids.push(String(body.id));
  }
  await waitFor(ids);
}

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Range {
  readonly start: string;
  readonly end: string;
}
const ranges = (items: readonly Range[]) =>
  items.length === 0 ? "none" : items.map((r) => `${r.start} to ${r.end}`).join(", ");

async function show() {
  for (const property of PROPERTIES) {
    const { body } = await call(
      "GET",
      `/v1/properties/${property}/availability?from=${day(0)}&to=${day(60)}`,
    );
    const sources = body.sources as { id: string; freshness: string }[];
    console.log(`\n${property}`);
    console.log(`  Closed nights: ${ranges(body.unavailable as Range[])}`);
    console.log(`  Calendars: ${sources.map((s) => `${s.id} ${s.freshness}`).join(", ")}`);
    if (!body.allCurrent)
      console.log("  Not every calendar is current: free nights may not be free.");
    const conflicts = (await call("GET", `/v1/properties/${property}/conflicts`)).body.items as {
      nights: Range[];
      a: { sourceId: string };
      b: { sourceId: string };
    }[];
    for (const conflict of conflicts) {
      console.log(
        `  Conflict: ${conflict.a.sourceId} and ${conflict.b.sourceId} both hold ${ranges(conflict.nights)}`,
      );
    }
    for (const source of SOURCES.filter((s) => s.property === property)) {
      const path = `/v1/properties/${property}/sources/${source.name}`;
      const releases = (await call("GET", `${path}/releases`)).body.items as { nights: Range[] }[];
      for (const release of releases) {
        console.log(
          `  Waiting for approval: ${source.name} no longer holds ${ranges(release.nights)}`,
        );
      }
      const attempt = (await call("GET", `${path}/attempts?limit=1`)).body.items as {
        result: string;
        failure: { code: string; httpStatus?: number } | null;
        issues: string[];
      }[];
      const last = attempt[0];
      if (last && last.result !== "complete") {
        const why = last.failure
          ? [last.failure.code, last.failure.httpStatus].filter(Boolean).join(" ")
          : last.issues.join(", ");
        console.log(`  Last read of ${source.name}: ${last.result} (${why})`);
      }
    }
  }
}

async function seed() {
  await waitForApi();
  for (const source of SOURCES) {
    const { status } = await call(
      "POST",
      `/v1/properties/${source.property}/sources`,
      { name: source.name, timeZone: "UTC", link: source.link, everyMinutes: 15 },
      [201, 409],
    );
    console.log(`${source.property}/${source.name}: ${status === 201 ? "added" : "already there"}`);
  }
  await syncAll();
  await show();
}

async function approve() {
  const ids: string[] = [];
  for (const source of SOURCES) {
    const path = `/v1/properties/${source.property}/sources/${source.name}`;
    const releases = (await call("GET", `${path}/releases`)).body.items as {
      id: string;
      wholeFeedVanished: boolean;
    }[];
    for (const release of releases) {
      if (release.wholeFeedVanished) {
        console.log(`Skipped ${source.name}: its whole calendar vanished. Check it by hand first.`);
        continue;
      }
      const { body } = await call(
        "POST",
        `${path}/releases/${encodeURIComponent(release.id)}/approvals`,
      );
      ids.push(String(body.id));
    }
  }
  if (ids.length === 0) console.log("Nothing waits for approval.");
  await waitFor(ids);
  await show();
}

export async function run(command: string | undefined) {
  switch (command) {
    case "seed":
      await seed();
      if (process.argv.includes("--stay")) {
        // For Compose's health check; then idle until stopped.
        writeFileSync("/tmp/seeded", "");
        process.on("SIGTERM", () => process.exit(0));
        setInterval(() => {}, 1 << 30);
      }
      return;
    case "show":
      return show();
    case "approve":
      return approve();
    case "token":
      return console.log(token());
    case "reset":
      await siteCall("POST", "/reset");
      await syncAll();
      return show();
    case "scenarios":
    case undefined: {
      const { scenarios } = (await siteCall("GET", "/scenarios")) as {
        scenarios: { name: string; about: string }[];
      };
      console.log("Scenarios, run with: docker compose run --rm demo <name>\n");
      for (const { name, about } of scenarios) console.log(`  ${name.padEnd(15)} ${about}`);
      return;
    }
    default: {
      const { about } = (await siteCall("POST", `/scenarios/${command}`)) as { about: string };
      console.log(about);
      await syncAll();
      return show();
    }
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  run(process.argv[2]).catch((error: unknown) => {
    console.error(
      error instanceof Failed ? error.message : "The demo stopped: is the lab running?",
    );
    process.exitCode = 1;
  });
}
