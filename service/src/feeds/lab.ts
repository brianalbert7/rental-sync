/**
 * Reading calendars from the lab's made-up booking site, for the Docker
 * Compose demonstration only.
 *
 * The library's downloader refuses private addresses, on purpose: a service
 * that fetches any link it is given could otherwise be pointed at its own
 * network (server-side request forgery). Inside Compose, the made-up site is
 * on exactly such a private address, with a certificate from a CA made at
 * start. Rather than weaken the library, the worker gets this narrow way in,
 * off unless `LAB_CALENDAR_HOST` is set:
 *
 * - one host name, matched exactly, and only over HTTPS on port 443;
 * - trusted only through the lab's own CA, never the system's, and never
 *   switched off by NODE_TLS_REJECT_UNAUTHORIZED;
 * - no redirects; otherwise the library's rules, copied from its downloader:
 *   the same size and time limits, the same failure codes and retries, and
 *   Retry-After honoured.
 *
 * While lab mode is on, every other link is refused (`host-not-allowed`), so
 * the lab can read no calendar but its own. With lab mode off, every link
 * goes through the library's `remoteCalendar`, as always.
 */

import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Agent, request } from "node:https";
import { type CalendarInput, CalendarUnavailable, type FetchFailureCode } from "rental-sync";
import { remoteCalendar } from "rental-sync/fetch";
import { ConfigError } from "../config.js";

type Env = Readonly<Record<string, string | undefined>>;

export interface LabCalendars {
  readonly host: string;
  /** The lab CA's certificate, in PEM. */
  readonly ca: string;
  /** Where to connect instead of the host's port 443. Tests only. */
  readonly connectTo?: { readonly address: string; readonly port: number };
}

/** The lab's settings, or null when the lab is off, as it is by default. */
export function labFromEnv(env: Env, read = (path: string) => readFileSync(path, "utf8")) {
  const host = env.LAB_CALENDAR_HOST;
  if (host === undefined) return null;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
    throw new ConfigError("LAB_CALENDAR_HOST must be a host name such as bookings.example.");
  }
  const path = env.LAB_CALENDAR_CA_FILE;
  if (path === undefined) throw new ConfigError("LAB_CALENDAR_HOST needs LAB_CALENDAR_CA_FILE.");
  let ca: string;
  try {
    ca = read(path);
  } catch {
    throw new ConfigError("LAB_CALENDAR_CA_FILE names a file that cannot be read.");
  }
  if (!ca.includes("BEGIN CERTIFICATE")) {
    throw new ConfigError("LAB_CALENDAR_CA_FILE does not hold a PEM certificate.");
  }
  return { host, ca } satisfies LabCalendars;
}

const MAX_BYTES = 2_000_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/** How the worker reads a link: the lab's own, or, with the lab off, as the library does. */
export function calendarFor(
  lab: LabCalendars | null,
  timeoutMs = 15_000,
): (link: string, signal: AbortSignal) => CalendarInput {
  if (!lab) return (link, signal) => remoteCalendar(link, { signal, timeoutMs });
  const agent = new Agent({ ca: lab.ca, keepAlive: false, rejectUnauthorized: true });
  return (link, signal) => {
    const url = URL.canParse(link) ? new URL(link) : null;
    if (url?.protocol === "https:" && url.hostname === lab.host && url.port === "") {
      return { read: () => readLab(url, lab, agent, signal, timeoutMs) };
    }
    // Still the library's checks first, so a malformed link reports as one.
    return remoteCalendar(link, { signal, timeoutMs, allowHost: () => false });
  };
}

function unavailable(code: FetchFailureCode, retryable: boolean): CalendarUnavailable {
  return new CalendarUnavailable({ code, retryable });
}

/** As the library's: seconds or a date, at most a day. */
function parseRetryAfter(value: string | undefined): number | null {
  if (value === undefined) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? null : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function statusFailure(response: IncomingMessage): CalendarUnavailable {
  const status = response.statusCode ?? 0;
  const retryAfterMs = parseRetryAfter(response.headers["retry-after"]);
  return new CalendarUnavailable({
    code: "http-status",
    retryable: status >= 500 || [408, 425, 429].includes(status),
    httpStatus: status,
    ...(retryAfterMs === null ? {} : { retryAfterMs }),
  });
}

async function readLab(
  url: URL,
  lab: LabCalendars,
  agent: Agent,
  outer: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([outer, deadline]);
  try {
    const response = await get(url, lab, agent, signal);
    try {
      // A redirect is a failure too: the lab has nowhere else to send a read.
      if (response.statusCode !== 200) throw statusFailure(response);
      return await readBody(response, signal);
    } finally {
      response.destroy();
    }
  } catch (error) {
    if (error instanceof CalendarUnavailable) throw error;
    // Checked first, so a read cut by our own time limit is reported as such.
    if (outer.aborted) throw unavailable("cancelled", true);
    if (deadline.aborted) throw unavailable("timeout", true);
    // The original error names the host and address: only its kind is kept.
    throw unavailable("network", true);
  }
}

function get(url: URL, lab: LabCalendars, agent: Agent, signal: AbortSignal) {
  const target = lab.connectTo
    ? { host: lab.connectTo.address, port: lab.connectTo.port, servername: lab.host }
    : { host: lab.host, port: 443 };
  return new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request(
      {
        ...target,
        path: url.pathname + url.search,
        method: "GET",
        headers: {
          Host: lab.host,
          Accept: "text/calendar, text/plain;q=0.5",
          "Accept-Encoding": "identity",
          "User-Agent": "rental-sync",
        },
        agent,
        rejectUnauthorized: true,
        signal,
      },
      resolve,
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

async function readBody(response: IncomingMessage, signal: AbortSignal): Promise<string> {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  if (encoding && encoding !== "identity") throw unavailable("unsupported-encoding", false);
  if (Number(response.headers["content-length"] ?? 0) > MAX_BYTES) {
    throw unavailable("too-large", false);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BYTES) throw unavailable("too-large", false);
      chunks.push(chunk);
    }
  } catch (error) {
    if (!signal.aborted && (error as NodeJS.ErrnoException).code === "ECONNRESET") {
      throw unavailable("cut-short", true);
    }
    throw error;
  }
  if (!response.complete) throw unavailable("cut-short", true);
  return Buffer.concat(chunks).toString("utf8");
}
