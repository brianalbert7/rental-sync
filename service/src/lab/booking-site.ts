/**
 * The lab's made-up booking site: synthetic calendars for two made-up
 * properties, served over HTTPS at `bookings.example` inside Docker Compose,
 * the way Airbnb, Vrbo and Booking.com serve theirs. Every name, UID and date
 * here is invented. Nothing here reads, or looks like, a real calendar.
 *
 * A second, internal port (not published) switches between demonstration
 * scenarios: a new booking, a cancellation, an outage, a cut-off file and a
 * double booking. `docker compose run --rm demo` drives it.
 */

import { existsSync, readFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer as createHttps } from "node:https";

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

type Trouble = "outage" | "cut-short";

export interface LabState {
  readonly stays: Map<Listing, Stay[]>;
  readonly trouble: Map<Listing, Trouble>;
  /** Scenarios applied since the last reset, in order. */
  readonly applied: string[];
}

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
    apply: (state) => state.trouble.set("city-loft-booking", "outage"),
  },
  "cut-short": {
    about:
      "The city loft's Airbnb calendar arrives cut off: the read is incomplete, and nothing it seems to drop is released.",
    apply: (state) => state.trouble.set("city-loft-airbnb", "cut-short"),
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

  const site = createHttps(tls, (request, response) => {
    const listing = /^\/feeds\/([a-z-]+)\.ics$/.exec(request.url ?? "")?.[1] as Listing | undefined;
    const stays = listing ? state.stays.get(listing) : undefined;
    if (request.method !== "GET" || !listing || !stays) {
      response.writeHead(404).end();
      return;
    }
    const trouble = state.trouble.get(listing);
    if (trouble === "outage") {
      response.writeHead(503, { "retry-after": "60" }).end("Service unavailable");
      return;
    }
    const text = calendarText(stays, anchor);
    const body = trouble === "cut-short" ? text.slice(0, Math.floor(text.length * 0.6)) : text;
    response.writeHead(200, { "content-type": "text/calendar; charset=utf-8" }).end(body);
  });

  const admin = createHttp((request, response) => {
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
