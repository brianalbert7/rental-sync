/**
 * The pieces the Docker lab adds: secrets read from files, the worker's narrow
 * way to read the made-up booking site, the lab's certificates and secrets, and
 * the booking site's calendars. The lab itself, running in Docker, is tested
 * by `npm run lab:test` (test-lab/).
 */

import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalendarUnavailable, readFeed, toCalendarDate, writeCalendar } from "rental-sync";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, withSecretFiles } from "../src/config.js";
import { calendarFor, type LabCalendars, labFromEnv } from "../src/feeds/lab.js";
import {
  anchorFrom,
  applyImport,
  calendarsOf,
  calendarText,
  canBook,
  faultOf,
  GENERATED_MAX,
  generatedStays,
  IMPORT_URL,
  type LabState,
  LISTINGS,
  listingOf,
  SCENARIOS,
} from "../src/lab/booking-site.js";
import { labCertificates } from "../src/lab/certificates.js";
import { SOURCES } from "../src/lab/demo.js";
import { EMPTY_CALENDAR, FAULTS, withDuplicates } from "../src/lab/faults.js";
import { setup } from "../src/lab/setup.js";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "rental-sync-lab-"));
  dirs.push(dir);
  return dir;
};

describe("secrets from files", () => {
  it("reads each secret from its _FILE, trimmed, and leaves the rest alone", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "url"), "postgres://lab@db/lab\n");
    const env = withSecretFiles({ DATABASE_URL_FILE: join(dir, "url"), PORT: "3000" });
    expect(env.DATABASE_URL).toBe("postgres://lab@db/lab");
    expect(env.PORT).toBe("3000");
  });

  it("refuses both forms at once, and an unreadable file, without quoting either", () => {
    const both = () => withSecretFiles({ LINK_KEYS: "1:abc", LINK_KEYS_FILE: "/x" });
    expect(both).toThrow(ConfigError);
    expect(both).toThrow("Set LINK_KEYS or LINK_KEYS_FILE, not both.");
    const missing = () => withSecretFiles({ API_TOKEN_HASHES_FILE: "/no/such/secret-file" });
    expect(missing).toThrow("API_TOKEN_HASHES_FILE names a file that cannot be read.");
    expect(missing).not.toThrow(/secret-file/);
  });

  it("only for the settings that hold secrets", () => {
    expect(withSecretFiles({ PORT_FILE: "/etc/hostname" })).toEqual({ PORT_FILE: "/etc/hostname" });
  });
});

describe("the lab's calendar reader", () => {
  const certs = labCertificates("bookings.example");

  async function site(
    handler: (path: string) => { status: number; body?: string; headers?: Record<string, string> },
    cert = certs.site,
  ) {
    const server = createServer({ key: cert.key, cert: cert.cert }, (request, response) => {
      const { status, body = "", headers = {} } = handler(request.url ?? "");
      response.writeHead(status, headers).end(body);
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const lab: LabCalendars = {
      host: "bookings.example",
      ca: certs.authority.cert,
      connectTo: { address: "127.0.0.1", port: (server.address() as AddressInfo).port },
    };
    return lab;
  }
  const read = (lab: LabCalendars, link = "https://bookings.example/feeds/x.ics") =>
    calendarFor(lab, 2_000)(link, new AbortController().signal).read();
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CalendarUnavailable);
    return error as CalendarUnavailable;
  };

  it("is off unless LAB_CALENDAR_HOST is set, and checks its settings", () => {
    expect(labFromEnv({})).toBeNull();
    expect(() => labFromEnv({ LAB_CALENDAR_HOST: "localhost" })).toThrow("host name");
    expect(() => labFromEnv({ LAB_CALENDAR_HOST: "bookings.example" })).toThrow(
      "LAB_CALENDAR_CA_FILE",
    );
    expect(() =>
      labFromEnv(
        { LAB_CALENDAR_HOST: "bookings.example", LAB_CALENDAR_CA_FILE: "/x" },
        () => "not pem",
      ),
    ).toThrow("PEM");
    expect(
      labFromEnv(
        { LAB_CALENDAR_HOST: "bookings.example", LAB_CALENDAR_CA_FILE: "/x" },
        () => certs.authority.cert,
      ),
    ).toEqual({ host: "bookings.example", ca: certs.authority.cert });
  });

  it("reads the lab's host, trusting the lab's CA", async () => {
    const lab = await site((path) => ({ status: 200, body: `calendar at ${path}` }));
    expect(await read(lab, "https://bookings.example/feeds/x.ics?v=1")).toBe(
      "calendar at /feeds/x.ics?v=1",
    );
  });

  it("reports failures with the library's codes", async () => {
    const lab = await site((path) =>
      path.includes("down")
        ? { status: 503 }
        : path.includes("gone")
          ? { status: 404 }
          : path.includes("moved")
            ? { status: 302, headers: { location: "https://elsewhere.example/" } }
            : { status: 200, body: "x".repeat(2_000_001) },
    );
    expect(await failure(read(lab, "https://bookings.example/down.ics"))).toMatchObject({
      code: "http-status",
      retryable: true,
      httpStatus: 503,
    });
    expect(await failure(read(lab, "https://bookings.example/gone.ics"))).toMatchObject({
      code: "http-status",
      retryable: false,
      httpStatus: 404,
    });
    // Redirects are not followed: the lab has nowhere else to send a read.
    expect(await failure(read(lab, "https://bookings.example/moved.ics"))).toMatchObject({
      code: "http-status",
      httpStatus: 302,
    });
    expect(await failure(read(lab, "https://bookings.example/big.ics"))).toMatchObject({
      code: "too-large",
    });
  });

  it("follows the library on retries, Retry-After, encodings and declared sizes", async () => {
    const lab = await site((path) =>
      path.includes("408")
        ? { status: 408 }
        : path.includes("busy")
          ? { status: 503, headers: { "retry-after": "60" } }
          : path.includes("gzip")
            ? { status: 200, body: "x", headers: { "content-encoding": "gzip" } }
            : { status: 200, body: "x", headers: { "content-length": "2000001" } },
    );
    expect(await failure(read(lab, "https://bookings.example/408.ics"))).toMatchObject({
      code: "http-status",
      retryable: true,
    });
    expect(await failure(read(lab, "https://bookings.example/busy.ics"))).toMatchObject({
      retryable: true,
      retryAfterMs: 60_000,
    });
    expect(await failure(read(lab, "https://bookings.example/gzip.ics"))).toMatchObject({
      code: "unsupported-encoding",
    });
    expect(await failure(read(lab, "https://bookings.example/declared.ics"))).toMatchObject({
      code: "too-large",
    });
  });

  /** A site that sends headers and part of a body, then does `then` with the socket. */
  async function stalling(then: "hang" | "cut") {
    const server = createServer(
      { key: certs.site.key, cert: certs.site.cert },
      (_request, response) => {
        response.writeHead(200, { "content-length": "1000" });
        response.write("BEGIN:VCALENDAR\r\n");
        if (then === "cut") setTimeout(() => response.socket?.destroy(), 50);
      },
    );
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return {
      host: "bookings.example",
      ca: certs.authority.cert,
      connectTo: { address: "127.0.0.1", port: (server.address() as AddressInfo).port },
    } satisfies LabCalendars;
  }

  it("tells a time limit, a cancel and a cut connection apart in the middle of a body", async () => {
    const link = "https://bookings.example/x.ics";
    const hang = await stalling("hang");
    expect(
      await failure(calendarFor(hang, 300)(link, new AbortController().signal).read()),
    ).toMatchObject({
      code: "timeout",
      retryable: true,
    });
    const cancel = new AbortController();
    setTimeout(() => cancel.abort(), 200);
    expect(await failure(calendarFor(hang, 5_000)(link, cancel.signal).read())).toMatchObject({
      code: "cancelled",
    });
    const cut = await stalling("cut");
    expect(
      await failure(calendarFor(cut, 5_000)(link, new AbortController().signal).read()),
    ).toMatchObject({
      code: "cut-short",
      retryable: true,
    });
  });

  it("trusts nothing but the lab's CA, even with NODE_TLS_REJECT_UNAUTHORIZED=0", async () => {
    const other = labCertificates("bookings.example");
    const lab = await site(() => ({ status: 200, body: "x" }), other.site);
    expect(await failure(read(lab))).toMatchObject({ code: "network" });
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      expect(await failure(read(lab))).toMatchObject({ code: "network" });
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    }
  });

  it("in lab mode, reads no other calendar", async () => {
    const lab = await site(() => ({ status: 200, body: "x" }));
    expect(await failure(read(lab, "https://calendar.example.com/feed.ics"))).toMatchObject({
      code: "host-not-allowed",
      retryable: false,
    });
    // Another port or plain http is not the lab's host either; the library's
    // own checks speak first.
    for (const link of ["https://bookings.example:8443/x.ics", "http://bookings.example/x.ics"]) {
      expect(await failure(read(lab, link))).toMatchObject({ code: "invalid-url" });
    }
  });

  it("with lab mode off, sends even the lab's host to the library, which refuses it", async () => {
    // bookings.example has no public address: the library's lookup fails or
    // refuses it. Either way it never reaches the lab's reader.
    const off = calendarFor(null, 2_000)(
      "https://bookings.example/x.ics",
      new AbortController().signal,
    );
    expect(["network", "address-not-allowed"]).toContain((await failure(off.read())).code);
  });
});

describe("the lab's certificates", () => {
  it("makes a CA and a server certificate for one name, signed by it", () => {
    const { authority, site } = labCertificates(
      "bookings.example",
      30,
      new Date("2027-01-01T00:00:00Z"),
    );
    const ca = new X509Certificate(authority.cert);
    const server = new X509Certificate(site.cert);
    expect(ca.ca).toBe(true);
    expect(server.ca).toBe(false);
    expect(server.subjectAltName).toBe("DNS:bookings.example");
    expect(server.checkHost("bookings.example")).toBe("bookings.example");
    expect(server.checkHost("other.example")).toBeUndefined();
    expect(server.checkIssued(ca)).toBe(true);
    expect(server.verify(ca.publicKey)).toBe(true);
    expect(new Date(server.validTo).toISOString()).toBe("2027-01-31T00:00:00.000Z");
  });

  // Found in review: a random serial starting 0x00 0x0… is invalid DER, about
  // one certificate in 256.
  it("always encodes valid DER, whatever the random serial", () => {
    for (let i = 0; i < 300; i++) {
      const { authority, site } = labCertificates("bookings.example");
      expect(() => new X509Certificate(authority.cert)).not.toThrow();
      expect(() => new X509Certificate(site.cert)).not.toThrow();
    }
  });
});

describe("the lab's setup", () => {
  it("makes every secret once, with tight modes, and keeps them on the next run", () => {
    const root = tempDir();
    const made = setup(root, "bookings.example");
    expect(made.sort()).toEqual(
      [
        "api/token-hashes",
        "database/url",
        "keys/link-keys",
        "ca/ca.pem",
        "client/api-token",
        "db/password",
        "grafana/admin-password",
        "site/anchor",
        "site/cert.pem",
        "site/key.pem",
      ].sort(),
    );
    const mode = (path: string) => statSync(join(root, path)).mode & 0o777;
    expect(mode("keys/link-keys")).toBe(0o600);
    expect(mode("site/key.pem")).toBe(0o600);
    expect(mode("client/api-token")).toBe(0o600);
    // The CA's key is never written: nothing can sign another certificate.
    expect(readdirSync(join(root, "ca"))).toEqual(["ca.pem"]);

    const url = readFileSync(join(root, "database/url"), "utf8");
    const password = readFileSync(join(root, "db/password"), "utf8");
    expect(url).toBe(`postgres://rental_sync:${password}@postgres:5432/rental_sync`);
    expect(readFileSync(join(root, "keys/link-keys"), "utf8")).toMatch(/^1:[A-Za-z0-9+/]{43}=$/);

    expect(setup(root, "bookings.example")).toEqual([]);
    expect(readFileSync(join(root, "db/password"), "utf8")).toBe(password);
  });

  it("makes the certificates again only near the end of their ten years, or if damaged", () => {
    const root = tempDir();
    setup(root, "bookings.example", new Date("2027-01-01T00:00:00Z"));
    const before = readFileSync(join(root, "site/cert.pem"), "utf8");
    expect(setup(root, "bookings.example", new Date("2036-01-01T00:00:00Z"))).toEqual([]);
    const renewed = ["ca/ca.pem", "site/key.pem", "site/cert.pem"];
    expect(setup(root, "bookings.example", new Date("2036-12-10T00:00:00Z"))).toEqual(renewed);
    expect(readFileSync(join(root, "site/cert.pem"), "utf8")).not.toBe(before);
    // A cut-off certificate, or one for another host, is made again.
    writeFileSync(join(root, "ca/ca.pem"), "-----BEGIN CERTIFICATE-----\nAAAA");
    expect(setup(root, "bookings.example")).toEqual(renewed);
    expect(setup(root, "other.example")).toEqual(renewed);
    // No temporary file is left behind.
    expect(readdirSync(join(root, "site")).sort()).toEqual(["anchor", "cert.pem", "key.pem"]);
  });
});

describe("the made-up booking site", () => {
  const today = new Date("2027-03-01T00:00:00Z");
  const state = (): LabState => ({
    stays: new Map([
      ["beach-house-airbnb", [{ uid: "a@x", from: 3, to: 7, summary: "Reserved" }]],
      [
        "beach-house-vrbo",
        [{ uid: "lab-v2@vrbo.example", from: 25, to: 30, summary: "Jordan Sample" }],
      ],
      ["city-loft-airbnb", []],
      ["city-loft-booking", []],
    ]),
    trouble: new Map(),
    applied: [],
    imports: new Map(),
  });

  it("imports only the lab API's published calendars, and keeps the last good import", () => {
    const token = `rsc_${"a".repeat(43)}`;
    expect(IMPORT_URL.test(`http://api:3000/calendars/${token}.ics`)).toBe(true);
    for (const url of [
      `http://api:3000/calendars/${token}.ics?x=1`,
      `http://169.254.169.254/calendars/${token}.ics`,
      `https://api:3000/calendars/${token}.ics`,
      "http://api:3000/v1/status",
    ]) {
      expect(IMPORT_URL.test(url), url).toBe(false);
    }
    const entry = { url: "", nights: [], imported: 0, kept: 0 };
    const ours = writeCalendar(
      [{ start: toCalendarDate("2027-03-04"), end: toCalendarDate("2027-03-08") }],
      { calendarId: "lab-calendar-1", now: today },
    );
    expect(applyImport(entry, 200, ours)).toBe(true);
    expect(entry.nights).toEqual([{ start: "2027-03-04", end: "2027-03-08" }]);
    // An outage, a cut-off file and junk all leave it as it was.
    expect(applyImport(entry, 503, null)).toBe(false);
    expect(applyImport(entry, 200, ours.slice(0, ours.length / 2))).toBe(false);
    expect(applyImport(entry, 200, "<html>Sign in</html>")).toBe(false);
    expect(entry).toMatchObject({ imported: 1, kept: 3 });
    expect(entry.nights).toEqual([{ start: "2027-03-04", end: "2027-03-08" }]);
  });

  it("refuses a booking for a night its own stays or its import block", () => {
    const lab = state();
    lab.imports.set("beach-house-vrbo", {
      url: "",
      nights: [{ start: "2027-03-04", end: "2027-03-08" }],
      imported: 1,
      kept: 0,
    });
    expect(canBook(lab, "beach-house-vrbo", 3, 4, today)).toBe(false);
    expect(canBook(lab, "beach-house-vrbo", 6, 9, today)).toBe(false);
    // The import ends on day 7: that is a departure day, free to arrive.
    expect(canBook(lab, "beach-house-vrbo", 7, 9, today)).toBe(true);
    expect(canBook(lab, "beach-house-vrbo", 26, 27, today)).toBe(false);
    expect(canBook(lab, "beach-house-vrbo", 1, 3, today)).toBe(true);
    expect(canBook(lab, "beach-house-vrbo", 8, 25, today)).toBe(true);
  });

  it("serves calendars the library reads completely", () => {
    const reading = readFeed(
      calendarText([{ uid: "a@x", from: 3, to: 7, summary: "Reserved" }], today),
      {
        propertyTimeZone: "UTC",
      },
    );
    expect(reading.status).toBe("complete");
    expect(reading.status !== "rejected" && reading.claims[0]?.ranges).toEqual([
      { start: "2027-03-04", end: "2027-03-08" },
    ]);
  });

  it("counts dates from the lab's first day, so they do not move at midnight", () => {
    expect(anchorFrom("2027-03-01\n").toISOString()).toBe("2027-03-01T00:00:00.000Z");
    const now = new Date("2027-05-09T22:00:00Z");
    expect(anchorFrom(null, now).toISOString()).toBe("2027-05-09T00:00:00.000Z");
    expect(anchorFrom("garbage", now).toISOString()).toBe("2027-05-09T00:00:00.000Z");
  });

  it("has a scenario for each story, each changing what it says", () => {
    const lab = state();
    SCENARIOS["new-booking"]?.apply(lab);
    expect(lab.stays.get("beach-house-airbnb")).toHaveLength(2);
    SCENARIOS.cancellation?.apply(lab);
    expect(lab.stays.get("beach-house-vrbo")).toEqual([]);
    SCENARIOS.outage?.apply(lab);
    SCENARIOS["cut-short"]?.apply(lab);
    expect([...lab.trouble]).toEqual([
      ["city-loft-booking", { kind: "status", status: 503, retryAfter: "60" }],
      ["city-loft-airbnb", { kind: "half" }],
    ]);
    SCENARIOS.recover?.apply(lab);
    expect(lab.trouble.size).toBe(0);
  });

  it("names every listing the demo adds, with links on the lab's host", () => {
    expect(SOURCES.map((s) => `${s.property}/${s.name}`)).toEqual([
      "beach-house/airbnb",
      "beach-house/vrbo",
      "city-loft/airbnb",
      "city-loft/booking",
    ]);
    expect(SOURCES.map((s) => s.listing)).toEqual([...LISTINGS]);
    expect(SOURCES[0]?.link).toBe("https://bookings.example/feeds/beach-house-airbnb.ics");
  });

  it("serves generated listings for load runs, the same every time, and nothing else", () => {
    expect(listingOf("/feeds/beach-house-airbnb.ics")).toBe("beach-house-airbnb");
    expect(listingOf("/feeds/gen-1.ics")).toBe("gen-1");
    expect(listingOf(`/feeds/gen-${GENERATED_MAX}.ics`)).toBe(`gen-${GENERATED_MAX}`);
    for (const path of [
      "/feeds/gen-0.ics",
      "/feeds/gen-01.ics",
      `/feeds/gen-${GENERATED_MAX + 1}.ics`,
      "/feeds/other.ics",
      "/feeds/gen-1.ics?x=1",
      "/gen-1.ics",
    ]) {
      expect(listingOf(path)).toBeNull();
    }
    expect(generatedStays(42)).toEqual(generatedStays(42));
    const reading = readFeed(calendarText(generatedStays(42), today), { propertyTimeZone: "UTC" });
    expect(reading.status).toBe("complete");
    expect(reading.status !== "rejected" && reading.claims).toHaveLength(5);
  });

  it("sends an older copy for a stale fault, and applies a fault for every generated listing", () => {
    const lab = state();
    const generated = calendarsOf(lab, "gen-7", today);
    expect(generated?.older).toBe(calendarText(generatedStays(7).slice(0, -1), today));
    SCENARIOS["new-booking"]?.apply(lab);
    const named = calendarsOf(lab, "beach-house-airbnb", today);
    expect(named?.now).toContain("lab-a3@airbnb.example");
    expect(named?.older).not.toContain("lab-a3@airbnb.example");
    expect(faultOf(lab, "gen-7")).toEqual({ kind: "none" });
    lab.trouble.set("gen", FAULTS.hang as never);
    expect(faultOf(lab, "gen-7")).toEqual({ kind: "hang" });
    expect(faultOf(lab, "beach-house-airbnb")).toEqual({ kind: "none" });
  });

  it("writes faults the library reads as faulty, never as a smaller calendar", () => {
    const text = calendarText(generatedStays(3), today);
    const doubled = readFeed(withDuplicates(text), { propertyTimeZone: "UTC" });
    expect(doubled.status).not.toBe("rejected");
    expect(doubled.issues.length).toBeGreaterThan(0);
    const empty = readFeed(EMPTY_CALENDAR, { propertyTimeZone: "UTC" });
    expect(empty.status !== "rejected" && empty.claims).toEqual([]);
    expect(Object.keys(FAULTS)).toContain("status-503");
  });
});
