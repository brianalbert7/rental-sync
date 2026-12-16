/**
 * Downloads a feed from a link somebody typed in.
 *
 * A server that fetches any link it is given can be pointed at things only the
 * server can reach (server-side request forgery). So every hop must use HTTPS
 * on its usual port, and the address is checked at the moment of connecting.
 * Checking the name first and connecting afterwards would look it up twice, and
 * an attacker's DNS can answer differently the second time.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { Agent, request } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { CalendarUnavailable, type FetchFailure } from "../failure.js";
import { isPublicAddress } from "./address.js";

export interface DownloadOptions {
  /** Return false to refuse a host. Asked again for every redirect. Default: any public host. */
  readonly allowHost?: (host: string) => boolean;
  /** For the whole download, redirects included. Default 15 seconds. */
  readonly timeoutMs?: number;
  /** Default 2,000,000. */
  readonly maxBytes?: number;
  /** Default 3. */
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
}

/** Replaced in tests, which need a server on this machine. Not exported by the package. */
export interface Network {
  readonly resolve: (host: string) => Promise<readonly string[]>;
  readonly allowAddress: (address: string) => boolean;
  readonly port: number;
  readonly ca?: string;
}

const INTERNET: Network = {
  resolve: async (host) => (await dnsLookup(host, { all: true })).map((found) => found.address),
  allowAddress: isPublicAddress,
  port: 443,
};

const MAX_URL_LENGTH = 2_048;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The link in the form it will be requested, or null if it never would be.
 * Use it to check a link before saving it. `webcal:` is read as `https:`.
 */
export function normalizeFeedUrl(link: string): string | null {
  return parseFeedUrl(link)?.href ?? null;
}

function parseFeedUrl(link: string, base?: URL): URL | null {
  const text = link.trim().replace(/^webcals?:/i, "https:");
  if (text.length > MAX_URL_LENGTH || !URL.canParse(text, base?.href)) return null;
  const url = new URL(text, base);
  if (url.protocol !== "https:" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  // URL has already turned forms like 0x7f.1 and 2130706433 into plain addresses.
  if (isIP(url.hostname) !== 0 || url.hostname.startsWith("[")) return null;
  url.hash = "";
  return url;
}

/** The feed's text. Throws `CalendarUnavailable` for anything less than the whole file. */
export async function downloadCalendar(
  link: string,
  options: DownloadOptions = {},
  network: Network = INTERNET,
): Promise<string> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
  const maxBytes = options.maxBytes ?? 2_000_000;
  let redirectsLeft = options.maxRedirects ?? 3;

  try {
    let url = parseFeedUrl(link);
    if (!url) throw unavailable("invalid-url", false);

    for (;;) {
      if (options.allowHost && !options.allowHost(url.hostname)) {
        throw unavailable("host-not-allowed", false);
      }
      const response = await get(url, signal, network);
      try {
        const status = response.statusCode ?? 0;
        if (status === 200) return await readBody(response, maxBytes, signal);

        const location = response.headers.location;
        if (![301, 302, 303, 307, 308].includes(status) || location === undefined) {
          throw statusFailure(response);
        }
        if (redirectsLeft <= 0) throw unavailable("too-many-redirects", false);
        redirectsLeft -= 1;
        url = parseFeedUrl(location, url);
        // A redirect to http:, to an address or to another port ends here.
        if (!url) throw unavailable("invalid-url", false);
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    if (error instanceof CalendarUnavailable) throw error;
    if (options.signal?.aborted) throw unavailable("cancelled", true);
    if (deadline.aborted) throw unavailable("timeout", true);
    // The original error names the host, so only its kind is kept.
    throw unavailable("network", true);
  }
}

function get(url: URL, signal: AbortSignal, network: Network): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        method: "GET",
        host: url.hostname,
        port: network.port,
        path: url.pathname + url.search,
        headers: {
          Host: url.host,
          Accept: "text/calendar, text/plain;q=0.5",
          // Uncompressed, so the size limit counts what is really received.
          "Accept-Encoding": "identity",
          "User-Agent": "rental-sync",
        },
        // One connection per request: a reused one would skip the address check.
        agent: new Agent({ keepAlive: false }),
        lookup: guardedLookup(network),
        // Said outright, so NODE_TLS_REJECT_UNAUTHORIZED=0 cannot switch it off.
        rejectUnauthorized: true,
        signal,
        ...(network.ca === undefined ? {} : { ca: network.ca }),
      },
      resolve,
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/** Node connects to the addresses this returns, so what is checked is what is used. */
function guardedLookup(network: Network): LookupFunction {
  return (host, options, callback) => {
    network.resolve(host).then(
      (addresses) => {
        // One private answer spoils them all: no honest feed host has one.
        if (addresses.length === 0 || !addresses.every(network.allowAddress)) {
          callback(unavailable("address-not-allowed", false), "", 0);
          return;
        }
        const found = addresses.map((address) => ({ address, family: isIP(address) }));
        const first = found[0];
        if (options.all) callback(null, found);
        else callback(null, first?.address ?? "", first?.family ?? 0);
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 0),
    );
  };
}

async function readBody(
  response: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const encoding = response.headers["content-encoding"]?.trim().toLowerCase();
  if (encoding && encoding !== "identity") throw unavailable("unsupported-encoding", false);
  if (Number(response.headers["content-length"] ?? 0) > maxBytes) {
    throw unavailable("too-large", false);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of response as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw unavailable("too-large", false);
      chunks.push(chunk);
    }
  } catch (error) {
    // Our own timeout ends the connection with the same code.
    if (!signal.aborted && (error as NodeJS.ErrnoException).code === "ECONNRESET") {
      throw unavailable("cut-short", true);
    }
    throw error;
  }
  if (!response.complete) throw unavailable("cut-short", true);
  return Buffer.concat(chunks).toString("utf8");
}

function statusFailure(response: IncomingMessage): CalendarUnavailable {
  const status = response.statusCode ?? 0;
  const retryAfterMs = parseRetryAfter(response.headers["retry-after"]);
  return new CalendarUnavailable({
    code: "http-status",
    // Others mean the link is wrong or was withdrawn: someone has to act.
    retryable: status >= 500 || [408, 425, 429].includes(status),
    httpStatus: status,
    ...(retryAfterMs === null ? {} : { retryAfterMs }),
  });
}

/** Seconds or a date (RFC 9110, 10.2.3), at most a day. */
function parseRetryAfter(value: string | undefined): number | null {
  if (value === undefined) return null;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(ms) ? null : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

function unavailable(code: FetchFailure["code"], retryable: boolean): CalendarUnavailable {
  return new CalendarUnavailable({ code, retryable });
}
