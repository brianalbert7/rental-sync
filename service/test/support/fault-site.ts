/**
 * A made-up booking site on a local port, over HTTPS with the lab's own
 * certificates, serving each listing's calendar with whatever fault a test
 * sets. Workers read it through the lab's real reader, so a fault goes the
 * whole way: TLS, HTTP, size and time limits, the library's reading, the
 * planner, the database.
 */

import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { type CalendarInput, CalendarUnavailable } from "rental-sync";
import { afterEach } from "vitest";
import { calendarFor, type LabCalendars } from "../../src/feeds/lab.js";
import { labCertificates } from "../../src/lab/certificates.js";
import { type Fault, serveFault } from "../../src/lab/faults.js";

export const SITE_HOST = "bookings.example";

const certificates = labCertificates(SITE_HOST);
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});

interface Listing {
  calendar: string;
  /** What a "stale" fault sends: an older copy. */
  older: string;
  fault: Fault;
}

export async function faultSite() {
  const listings = new Map<string, Listing>();
  /** Requests being answered now, by listing, and the most at once. */
  const active = new Map<string, number>();
  let mostAtOnce = 0;
  let requests = 0;

  const server = createServer(
    { key: certificates.site.key, cert: certificates.site.cert },
    (request, response) => {
      const name = /^\/feeds\/([a-z0-9-]+)\.ics$/.exec(request.url ?? "")?.[1];
      const listing = name ? listings.get(name) : undefined;
      if (!name || !listing) {
        response.writeHead(404).end();
        return;
      }
      requests++;
      active.set(name, (active.get(name) ?? 0) + 1);
      mostAtOnce = Math.max(mostAtOnce, active.get(name) ?? 0);
      response.on("close", () => active.set(name, (active.get(name) ?? 1) - 1));
      serveFault(response, listing.fault, listing.calendar, listing.older);
    },
  );
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const lab: LabCalendars = {
    host: SITE_HOST,
    ca: certificates.authority.cert,
    connectTo: { address: "127.0.0.1", port: (server.address() as AddressInfo).port },
  };

  return {
    lab,
    /** The link a source uses for `name`. */
    link: (name: string) => `https://${SITE_HOST}/feeds/${name}.ics`,
    /** Sets what a listing's calendar says now, keeping its fault. */
    calendar(name: string, calendar: string, older?: string) {
      const listing = listings.get(name);
      listings.set(name, {
        calendar,
        older: older ?? listing?.older ?? calendar,
        fault: listing?.fault ?? { kind: "none" },
      });
    },
    fault(name: string, fault: Fault) {
      const listing = listings.get(name);
      if (!listing) throw new Error(`No listing ${name}`);
      listing.fault = fault;
    },
    /** The worker's `inputFor`: the lab's reader, with this time limit. */
    reader(timeoutMs = 1_000) {
      const read = calendarFor(lab, timeoutMs);
      return (_source: unknown, link: string, signal: AbortSignal): CalendarInput =>
        read(link, signal);
    },
    mostAtOnce: () => mostAtOnce,
    requests: () => requests,
  };
}

export type FaultSite = Awaited<ReturnType<typeof faultSite>>;

export { CalendarUnavailable };
