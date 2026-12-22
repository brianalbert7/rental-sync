/**
 * The ways a booking site's calendar can go wrong, as the made-up site serves
 * them. One list, used by the Docker lab's booking site and by the in-process
 * failure tests, so both test the same faults the same way.
 *
 * Every fault here is something real calendar links do now and then: a site
 * that is down or slow, a sign-in page instead of a calendar, a file cut off,
 * an empty calendar during an incident, an old cached copy, events listed
 * twice. None of them may open a blocked night.
 */

import type { ServerResponse } from "node:http";

export type Fault =
  /** The calendar as it is. */
  | { readonly kind: "none" }
  /** An error status, such as 503 with Retry-After, 500 or 429. */
  | { readonly kind: "status"; readonly status: number; readonly retryAfter?: string }
  /** The whole answer, after a wait: within the reader's limit, or past it. */
  | { readonly kind: "slow"; readonly delayMs: number }
  /** Headers at once, then the body a few bytes at a time. */
  | { readonly kind: "drip"; readonly everyMs: number }
  /** The connection is taken, and nothing ever comes back. */
  | { readonly kind: "hang" }
  /** 200 with a sign-in page, as a site sends when a link's secret is no longer valid. */
  | { readonly kind: "sign-in" }
  /** The first half of the calendar, then a clean end. */
  | { readonly kind: "half" }
  /** Part of the calendar, then the connection is reset. */
  | { readonly kind: "reset" }
  /** A valid calendar with no events at all. */
  | { readonly kind: "empty-calendar" }
  /** 200 with nothing in it. */
  | { readonly kind: "empty-body" }
  /** 200 with something that is not a calendar. */
  | { readonly kind: "garbage" }
  /** Every event listed twice, and one UID reused for another stay. */
  | { readonly kind: "duplicates" }
  /** An old cached copy: given by the caller, the calendar as it was before. */
  | { readonly kind: "stale" }
  /** A redirect to somewhere else. */
  | { readonly kind: "redirect" }
  /** Larger than any calendar should be. */
  | { readonly kind: "huge" };

export type FaultKind = Fault["kind"];

/** Each fault with default settings, by name: what the lab's admin port accepts. */
export const FAULTS: Record<string, Fault> = {
  none: { kind: "none" },
  "status-503": { kind: "status", status: 503, retryAfter: "60" },
  "status-500": { kind: "status", status: 500 },
  "status-429": { kind: "status", status: 429, retryAfter: "120" },
  "status-404": { kind: "status", status: 404 },
  slow: { kind: "slow", delayMs: 2_000 },
  "too-slow": { kind: "slow", delayMs: 30_000 },
  drip: { kind: "drip", everyMs: 1_000 },
  hang: { kind: "hang" },
  "sign-in": { kind: "sign-in" },
  half: { kind: "half" },
  reset: { kind: "reset" },
  "empty-calendar": { kind: "empty-calendar" },
  "empty-body": { kind: "empty-body" },
  garbage: { kind: "garbage" },
  duplicates: { kind: "duplicates" },
  stale: { kind: "stale" },
  redirect: { kind: "redirect" },
  huge: { kind: "huge" },
};

const SIGN_IN = `<!DOCTYPE html>
<html><head><title>Sign in</title></head>
<body><form method="post" action="/login"><input name="email"><input name="password" type="password"></form></body></html>
`;

const CALENDAR_HEADERS = { "content-type": "text/calendar; charset=utf-8" };

/** An empty calendar, as some sites send during an incident. */
export const EMPTY_CALENDAR =
  "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Rental Sync lab//Made-up booking site//EN\r\nEND:VCALENDAR\r\n";

/** Every event twice, and the first event's UID reused for a stay a week later. */
export function withDuplicates(text: string): string {
  const events = text.match(/BEGIN:VEVENT\r\n[\s\S]*?END:VEVENT\r\n/g) ?? [];
  if (events.length === 0) return text;
  const first = events[0] as string;
  const reused = first.replace(
    /(DTSTART;VALUE=DATE:|DTEND;VALUE=DATE:)(\d{8})/g,
    (_, name: string, day: string) => `${name}${shiftDays(day, 7)}`,
  );
  const body = [...events, ...events, reused].join("");
  return text.replace(/BEGIN:VEVENT\r\n[\s\S]*END:VEVENT\r\n/, body);
}

function shiftDays(day: string, days: number): string {
  const at = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(4, 6)) - 1, Number(day.slice(6)));
  return new Date(at + days * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "");
}

/**
 * Answers one request for a calendar with `fault`. `calendar` is the text the
 * site would send; `older` is an earlier copy of it, for "stale".
 */
export function serveFault(
  response: ServerResponse,
  fault: Fault,
  calendar: string,
  older: string = EMPTY_CALENDAR,
): void {
  switch (fault.kind) {
    case "none":
      response.writeHead(200, CALENDAR_HEADERS).end(calendar);
      return;
    case "status":
      response
        .writeHead(fault.status, fault.retryAfter ? { "retry-after": fault.retryAfter } : {})
        .end("Unavailable");
      return;
    case "slow": {
      const timer = setTimeout(
        () => response.writeHead(200, CALENDAR_HEADERS).end(calendar),
        fault.delayMs,
      );
      response.on("close", () => clearTimeout(timer));
      return;
    }
    case "drip": {
      response.writeHead(200, CALENDAR_HEADERS);
      let at = 0;
      const timer = setInterval(() => {
        if (at >= calendar.length) {
          clearInterval(timer);
          response.end();
          return;
        }
        response.write(calendar.slice(at, at + 16));
        at += 16;
      }, fault.everyMs);
      response.on("close", () => clearInterval(timer));
      return;
    }
    case "hang":
      // Nothing is sent. The reader's own time limit ends it.
      return;
    case "sign-in":
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(SIGN_IN);
      return;
    case "half":
      response.writeHead(200, CALENDAR_HEADERS).end(calendar.slice(0, calendar.length / 2));
      return;
    case "reset":
      response.writeHead(200, CALENDAR_HEADERS);
      response.write(calendar.slice(0, calendar.length / 2), () => response.socket?.destroy());
      return;
    case "empty-calendar":
      response.writeHead(200, CALENDAR_HEADERS).end(EMPTY_CALENDAR);
      return;
    case "empty-body":
      response.writeHead(200, CALENDAR_HEADERS).end();
      return;
    case "garbage":
      response
        .writeHead(200, CALENDAR_HEADERS)
        .end('{"error":"internal","trace":"at Handler.run (app.js:42)"}\n');
      return;
    case "duplicates":
      response.writeHead(200, CALENDAR_HEADERS).end(withDuplicates(calendar));
      return;
    case "stale":
      response.writeHead(200, CALENDAR_HEADERS).end(older);
      return;
    case "redirect":
      response.writeHead(302, { location: "https://elsewhere.example/feed.ics" }).end();
      return;
    case "huge": {
      response.writeHead(200, CALENDAR_HEADERS);
      const filler = `X-FILLER:${"x".repeat(990)}\r\n`;
      for (let i = 0; i < 2_100; i++) response.write(filler);
      response.end(calendar);
      return;
    }
  }
}
