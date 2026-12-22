/**
 * The lab's made-up booking site: synthetic calendars for two made-up
 * properties, served over HTTPS at `bookings.example` inside Docker Compose,
 * the way Airbnb, Vrbo and Booking.com serve theirs. Every name, UID and date
 * here is invented. Nothing here reads, or looks like, a real calendar.
 *
 * A second, internal port (not published) switches between demonstration
 * scenarios: a new booking, a cancellation, an outage, a cut-off file and a
 * double booking. `docker compose run --rm demo` drives it. The same port sets
 * any fault from `faults.ts` on any listing, and the site serves generated
 * listings for load runs: `npm run lab:bench` uses both.
 *
 * Like a real site, each listing can import one calendar by link: the one
 * the service publishes for it (milestone 7). It refreshes every minute, or
 * when told to, keeps its last import when a download fails, and refuses a
 * booking for a night that is blocked. `docker compose run --rm demo two-way`
 * sets it up.
 */

import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";
import { mergeRanges, readFeed, subtractRanges, toCalendarDate } from "rental-sync";
import { FAULTS, type Fault, serveFault } from "./faults.js";

const DAY = 86_400_000;

/** A stay, as days from the lab's first day: arrival and departure. */
interface Stay {
  readonly uid: string;
  readonly from: number;
  readonly to: number;
  /** What the site writes in SUMMARY: some sites name the guest. All made up. */
  readonly summary: string;
}

export const LISTINGS = [
  "beach-house-airbnb",
  "beach-house-vrbo",
  "city-loft-airbnb",
  "city-loft-booking",
] as const;
export type Listing = (typeof LISTINGS)[number];

export interface LabState {
  readonly stays: Map<Listing, Stay[]>;
  /** What is wrong with a listing's calendar now: by listing, or `gen` for every generated one. */
  readonly trouble: Map<string, Fault>;
  /** Scenarios applied since the last reset, in order. */
  readonly applied: string[];
  /** What each listing imports: the link, never shown, and the last import that worked. */
  readonly imports: Map<Listing, Import>;
}

interface Import {
  /** Secret: never returned, logged or printed. */
  readonly url: string;
  nights: { start: string; end: string }[];
  imported: number;
  kept: number;
}

/**
 * Only the lab API's own published calendars: the site fetches whatever it
 * is given, so anything else is refused, and it cannot be pointed elsewhere.
 */
export const IMPORT_URL = /^http:\/\/api:3000\/calendars\/rsc_[A-Za-z0-9_-]{43}\.ics$/;

function baseline(): LabState {
  return {
    stays: new Map<Listing, Stay[]>([
      [
        "beach-house-airbnb",
        [
          { uid: "lab-a1@airbnb.example", from: 3, to: 7, summary: "Reserved" },
          { uid: "lab-a2@airbnb.example", from: 14, to: 18, summary: "Reserved" },
        ],
      ],
      [
        "beach-house-vrbo",
        [
          // Vrbo-like sites put the guest's name in the summary: made up here,
          // and never shown by the service or written to its logs.
          { uid: "lab-v1@vrbo.example", from: 9, to: 12, summary: "Avery Example" },
          { uid: "lab-v2@vrbo.example", from: 25, to: 30, summary: "Jordan Sample" },
        ],
      ],
      ["city-loft-airbnb", [{ uid: "lab-c1@airbnb.example", from: 2, to: 5, summary: "Reserved" }]],
      [
        "city-loft-booking",
        [{ uid: "lab-b1@booking.example", from: 10, to: 13, summary: "CLOSED - Not available" }],
      ],
    ]),
    trouble: new Map(),
    applied: [],
    imports: new Map(),
  };
}

/** What each scenario does to the site. Each says, for a person, what to expect. */
export const SCENARIOS: Record<string, { readonly about: string; apply(state: LabState): void }> = {
  "new-booking": {
    about: "A guest books the beach house on Airbnb: the nights are blocked after the next read.",
    apply: (state) =>
      state.stays
        .get("beach-house-airbnb")
        ?.push({ uid: "lab-a3@airbnb.example", from: 40, to: 44, summary: "Reserved" }),
  },
  cancellation: {
    about:
      "A guest cancels the beach house on Vrbo: the nights stay closed, and a release waits for a person to approve.",
    apply: (state) => {
      const stays = state.stays.get("beach-house-vrbo") ?? [];
      state.stays.set(
        "beach-house-vrbo",
        stays.filter((stay) => stay.uid !== "lab-v2@vrbo.example"),
      );
    },
  },
  outage: {
    about:
      "The city loft's Booking.com calendar answers 503: the read fails, every night stays held, and the source goes stale if it lasts.",
    apply: (state) => state.trouble.set("city-loft-booking", FAULTS["status-503"] as Fault),
  },
  "cut-short": {
    about:
      "The city loft's Airbnb calendar arrives cut off: the read is incomplete, and nothing it seems to drop is released.",
    apply: (state) => state.trouble.set("city-loft-airbnb", FAULTS.half as Fault),
  },
  "double-booking": {
    about:
      "Vrbo takes a booking for nights Airbnb already sold: both stay blocked, and the property shows a conflict.",
    apply: (state) =>
      state.stays
        .get("beach-house-vrbo")
        ?.push({ uid: "lab-v3@vrbo.example", from: 15, to: 17, summary: "Riley Placeholder" }),
  },
  recover: {
    about: "Every calendar answers normally again.",
    apply: (state) => state.trouble.clear(),
  },
};

const date = (today: Date, days: number) =>
  new Date(today.getTime() + days * DAY).toISOString().slice(0, 10).replaceAll("-", "");

/** The listing's calendar as iCalendar text, dates counted from `anchor`. */
export function calendarText(stays: readonly Stay[], anchor: Date): string {
  const today = anchor;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Rental Sync lab//Made-up booking site//EN",
    "CALSCALE:GREGORIAN",
  ];
  for (const stay of stays) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${stay.uid}`,
      `DTSTAMP:${date(today, 0)}T000000Z`,
      `DTSTART;VALUE=DATE:${date(today, stay.from)}`,
      `DTEND;VALUE=DATE:${date(today, stay.to)}`,
      `SUMMARY:${stay.summary}`,
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * The lab's first day, which setup saves. Dates count from it, not from today:
 * counted from today, every booking would move by a day at midnight, and the
 * service would rightly see each one as changed.
 */
export function anchorFrom(text: string | null, now = new Date()): Date {
  if (text && /^\d{4}-\d{2}-\d{2}$/.test(text.trim())) return new Date(`${text.trim()}T00:00:00Z`);
  return startOfToday(now);
}

/**
 * Generated listings, `gen-1` to `gen-20000`, for load runs: five made-up
 * stays each, spread over the next six months, the same every time for the
 * same number. Their UIDs and summaries say only that they are generated.
 */
export const GENERATED_MAX = 20_000;

export function generatedStays(n: number): Stay[] {
  return Array.from({ length: 5 }, (_, k) => {
    const from = 1 + ((n * 7 + k * 37) % 170);
    return {
      uid: `gen-${n}-${k}@load.example`,
      from,
      to: from + 2 + ((n + k) % 4),
      summary: "Reserved",
    };
  });
}

/** Which listing a path asks for, if it is one: a named one, or `gen-<n>`. */
export function listingOf(path: string): string | null {
  const name = /^\/feeds\/([a-z0-9-]+)\.ics$/.exec(path)?.[1];
  if (!name) return null;
  if ((LISTINGS as readonly string[]).includes(name)) return name;
  const n = /^gen-([1-9]\d{0,4})$/.exec(name)?.[1];
  return n && Number(n) <= GENERATED_MAX ? name : null;
}

/**
 * What the site sends for `listing` now, and the older copy a "stale" fault
 * sends: the baseline for a named listing, and the stays without the last
 * one for a generated listing.
 */
export function calendarsOf(
  state: LabState,
  listing: string,
  anchor: Date,
): { now: string; older: string } | null {
  if (listing.startsWith("gen-")) {
    const stays = generatedStays(Number(listing.slice(4)));
    return {
      now: calendarText(stays, anchor),
      older: calendarText(stays.slice(0, -1), anchor),
    };
  }
  const stays = state.stays.get(listing as Listing);
  if (!stays) return null;
  return {
    now: calendarText(stays, anchor),
    older: calendarText(baseline().stays.get(listing as Listing) ?? [], anchor),
  };
}

/** The fault for a listing: its own, else the one for every generated listing. */
export function faultOf(state: LabState, listing: string): Fault {
  return (
    state.trouble.get(listing) ??
    (listing.startsWith("gen-") ? state.trouble.get("gen") : undefined) ?? { kind: "none" }
  );
}

/**
 * The site reads what it downloaded. Only a whole calendar replaces the last
 * import: an error or a file it cannot fully read keeps it, as sites do.
 */
export function applyImport(entry: Import, status: number, body: string | null): boolean {
  const reading =
    status === 200 && body !== null ? readFeed(body, { propertyTimeZone: "UTC" }) : null;
  if (reading?.status !== "complete") {
    entry.kept++;
    return false;
  }
  entry.nights = mergeRanges(reading.claims.flatMap((claim) => claim.ranges)).map((range) => ({
    start: String(range.start),
    end: String(range.end),
  }));
  entry.imported++;
  return true;
}

/** Whether a guest could book these days: none taken by a stay or by the import. */
export function canBook(state: LabState, listing: Listing, from: number, to: number, anchor: Date) {
  const day = (n: number) =>
    toCalendarDate(new Date(anchor.getTime() + n * DAY).toISOString().slice(0, 10));
  const wanted = { start: day(from), end: day(to) };
  const taken = [
    ...(state.stays.get(listing) ?? []).map((stay) => ({
      start: day(stay.from),
      end: day(stay.to),
    })),
    ...(state.imports.get(listing)?.nights ?? []).map((n) => ({
      start: toCalendarDate(n.start),
      end: toCalendarDate(n.end),
    })),
  ];
  const free = subtractRanges([wanted], taken);
  return free.length === 1 && free[0]?.start === wanted.start && free[0]?.end === wanted.end;
}

async function refreshImport(entry: Import): Promise<boolean> {
  try {
    // Never followed elsewhere: the link was checked, a redirect would not be.
    const response = await fetch(entry.url, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    return applyImport(entry, response.status, response.ok ? await response.text() : null);
  } catch {
    return applyImport(entry, 0, null);
  }
}

async function bodyOf(request: IncomingMessage): Promise<unknown> {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 4_096) return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function startOfToday(now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function main(env = process.env) {
  let state = baseline();
  const anchorFile = env.LAB_ANCHOR_FILE ?? "/run/secrets/site/anchor";
  const anchor = anchorFrom(existsSync(anchorFile) ? readFileSync(anchorFile, "utf8") : null);
  const tls = {
    key: readFileSync(env.LAB_TLS_KEY_FILE ?? "/lab/tls/bookings-key.pem"),
    cert: readFileSync(env.LAB_TLS_CERT_FILE ?? "/lab/tls/bookings-cert.pem"),
  };

  /** Calendar requests answered, by fault, for load runs. */
  let served: Record<string, number> = {};
  const site = createHttps(tls, (request, response) => {
    const listing = listingOf(request.url ?? "");
    const calendars = listing ? calendarsOf(state, listing, anchor) : null;
    if (request.method !== "GET" || !listing || !calendars) {
      response.writeHead(404).end();
      return;
    }
    const fault = faultOf(state, listing);
    served[fault.kind] = (served[fault.kind] ?? 0) + 1;
    serveFault(response, fault, calendars.now, calendars.older);
  });

  const refreshAll = async () => {
    for (const entry of state.imports.values()) await refreshImport(entry);
  };
  // Sites refresh on their own schedule; this one every minute.
  setInterval(() => void refreshAll(), Number(env.LAB_IMPORT_EVERY_MS ?? 60_000)).unref();

  const admin = createHttp(async (request, response) => {
    const send = (status: number, body: unknown) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(`${JSON.stringify(body)}\n`);
    const path = request.url ?? "/";
    if (request.method === "GET" && path === "/healthz") return send(200, { status: "ok" });
    if (request.method === "GET" && path === "/scenarios") {
      return send(200, {
        applied: state.applied,
        scenarios: Object.entries(SCENARIOS).map(([name, { about }]) => ({ name, about })),
      });
    }
    if (request.method === "POST" && path === "/reset") {
      state = baseline();
      return send(200, { applied: [] });
    }
    if (request.method === "GET" && path === "/stats") return send(200, { served });
    if (request.method === "GET" && path === "/imports") {
      // Never the link.
      return send(200, {
        imports: Object.fromEntries(
          [...state.imports].map(([listing, { nights, imported, kept }]) => [
            listing,
            { nights, imported, kept },
          ]),
        ),
      });
    }
    // PUT /imports/<listing> {"url": "..."}: what the listing imports from now on.
    const importing = /^\/imports\/([a-z-]+)$/.exec(path)?.[1] as Listing | undefined;
    if (request.method === "PUT" && importing && state.stays.has(importing)) {
      const body = (await bodyOf(request)) as { url?: unknown } | null;
      if (typeof body?.url !== "string" || !IMPORT_URL.test(body.url)) {
        return send(400, { error: "Only the lab API's published calendars can be imported." });
      }
      const entry: Import = { url: body.url, nights: [], imported: 0, kept: 0 };
      state.imports.set(importing, entry);
      await refreshImport(entry);
      return send(200, { listing: importing, nights: entry.nights });
    }
    if (request.method === "POST" && path === "/imports/refresh") {
      await refreshAll();
      return send(200, { refreshed: state.imports.size });
    }
    // POST /bookings/<listing>?from=<day>&to=<day>: a guest tries to book.
    const booking = /^\/bookings\/([a-z-]+)\?from=(\d{1,3})&to=(\d{1,3})$/.exec(path);
    const listing = booking?.[1] as Listing | undefined;
    if (request.method === "POST" && booking && listing && state.stays.has(listing)) {
      const [from, to] = [Number(booking[2]), Number(booking[3])];
      if (!(from < to)) return send(400, { error: "from must be before to" });
      if (!canBook(state, listing, from, to, anchor)) {
        return send(409, { booked: false, why: "Some of those nights are not available." });
      }
      const uid = `lab-guest-${listing}-${from}-${to}@bookings.example`;
      state.stays.get(listing)?.push({ uid, from, to, summary: "Reserved" });
      return send(201, { booked: true });
    }
    if (request.method === "DELETE" && path === "/stats") {
      served = {};
      return send(200, { served });
    }
    if (request.method === "GET" && path === "/faults") {
      return send(200, { faults: Object.fromEntries(state.trouble), names: Object.keys(FAULTS) });
    }
    if (request.method === "DELETE" && path === "/faults") {
      state.trouble.clear();
      return send(200, { faults: {} });
    }
    // POST /faults/<name>?listings=gen,beach-house-airbnb
    const faulted = /^\/faults\/([a-z0-9-]+)(?:\?listings=([a-z0-9,-]+))?$/.exec(path);
    if (request.method === "POST" && faulted) {
      const name = faulted[1] as string;
      const fault = Object.hasOwn(FAULTS, name) ? FAULTS[name] : undefined;
      const listings = (faulted[2] ?? "").split(",").filter(Boolean);
      const known = listings.every(
        (name) => name === "gen" || listingOf(`/feeds/${name}.ics`) !== null,
      );
      if (!fault || listings.length === 0 || !known) {
        return send(400, { error: "POST /faults/<name>?listings=<gen or listing,...>" });
      }
      for (const name of listings) state.trouble.set(name, fault);
      return send(200, { faults: Object.fromEntries(state.trouble) });
    }
    const name = /^\/scenarios\/([a-z-]+)$/.exec(path)?.[1];
    const scenario = name ? SCENARIOS[name] : undefined;
    if (request.method === "POST" && name && scenario) {
      scenario.apply(state);
      state.applied.push(name);
      return send(200, { applied: state.applied, about: scenario.about });
    }
    return send(404, { error: "Unknown. GET /scenarios lists them." });
  });

  site.listen(Number(env.LAB_SITE_PORT ?? 443), "0.0.0.0");
  admin.listen(Number(env.LAB_ADMIN_PORT ?? 8080), "0.0.0.0");
  const stop = () => {
    site.close();
    admin.close();
    site.closeAllConnections();
    admin.closeAllConnections();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  console.log("Made-up booking site: calendars on 443, scenarios on 8080.");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
