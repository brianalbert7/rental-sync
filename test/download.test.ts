import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CalendarUnavailable } from "../src/failure.js";
import { isPublicAddress } from "../src/node/address.js";
import {
  type DownloadOptions,
  downloadCalendar,
  type Network,
  normalizeFeedUrl,
} from "../src/node/download.js";

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

const LINK = "https://feeds.example/calendar.ics?token=secret-token";
let server: Server;
let network: Network;
let handler: Handler;
let requests: { host: string; path: string }[];
let resolved: string[];

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "rental-sync-tls-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test"],
      ...["-addext", "subjectAltName=DNS:feeds.example,DNS:other.example"],
      ...["-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" },
  );
  const tls = { key: readFileSync(key), cert: readFileSync(cert, "utf8") };
  rmSync(dir, { recursive: true });

  server = createServer(tls, (request, response) => {
    requests.push({ host: request.headers.host ?? "", path: request.url ?? "" });
    handler(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  network = {
    resolve: async (host) => {
      resolved.push(host);
      return ["127.0.0.1"];
    },
    allowAddress: (address) => address === "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    ca: tls.cert,
  };
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  requests = [];
  resolved = [];
  handler = (_request, response) => response.end("calendar text é");
});

const download = (options?: DownloadOptions, changed: Partial<Network> = {}, link = LINK) =>
  downloadCalendar(link, options, { ...network, ...changed });

async function failure(attempt: Promise<string>): Promise<CalendarUnavailable> {
  const error = await attempt.then(
    () => new Error("It succeeded"),
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CalendarUnavailable)) throw error;
  // Whatever went wrong, the link and its host must not be in the error.
  expect(inspect(error, { showHidden: true, depth: 5 })).not.toMatch(/secret|\.example/);
  return error;
}

const redirect =
  (location: string, status = 302): Handler =>
  (_request, response) =>
    response.writeHead(status, { Location: location }).end();

describe("links", () => {
  it.each([
    ["https://feeds.example/a.ics?s=1", "https://feeds.example/a.ics?s=1"],
    ["webcal://feeds.example/a.ics", "https://feeds.example/a.ics"],
    ["  https://feeds.example:443/a.ics#top ", "https://feeds.example/a.ics"],
  ])("accepts %s", (link, expected) => {
    expect(normalizeFeedUrl(link)).toBe(expected);
  });

  it.each([
    "",
    "calendar.ics",
    "http://feeds.example/a.ics",
    "ftp://feeds.example/a.ics",
    "file:///etc/passwd",
    "https://user:password@feeds.example/a.ics",
    "https://feeds.example:8443/a.ics",
    "https://127.0.0.1/a.ics",
    "https://2130706433/a.ics",
    "https://0x7f.1/a.ics",
    "https://127.0.0.1./a.ics",
    "https://[::1]/a.ics",
    `https://feeds.example/${"a".repeat(3_000)}`,
  ])("refuses %s", async (link) => {
    expect(normalizeFeedUrl(link)).toBeNull();
    expect(await failure(download({}, {}, link))).toMatchObject({
      code: "invalid-url",
      retryable: false,
    });
    expect(resolved).toEqual([]);
  });
});

describe("addresses", () => {
  it.each(["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111"])(
    "%s is public",
    (address) => expect(isPublicAddress(address)).toBe(true),
  );

  it.each([
    ...["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.9.9.9", "169.254.169.254"],
    ...["172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1"],
    ...["255.255.255.255", "168.63.129.16", "100.100.100.200"],
    ...["::", "::1", "fe80::1", "fc00::1", "fd00:ec2::254", "ff02::1"],
    ...["::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a9fe:a9fe", "2002:7f00:1::", "2001::1"],
    ...["fe80::1%en0", "", "localhost", "127.1"],
  ])("%j is refused", (address) => expect(isPublicAddress(address)).toBe(false));

  it("makes no connection to a name that leads to a private address", async () => {
    const error = await failure(download({}, { allowAddress: isPublicAddress }));
    expect(error).toMatchObject({ code: "address-not-allowed", retryable: false });
    expect(requests).toEqual([]);
  });

  it("refuses a name with one public and one private address", async () => {
    const resolve = async () => ["127.0.0.1", "10.0.0.1"];
    expect((await failure(download({}, { resolve }))).code).toBe("address-not-allowed");
    expect(requests).toEqual([]);
  });

  it("looks a name up once per connection, so a second answer is never used", async () => {
    let lookups = 0;
    const resolve = async () => {
      lookups += 1;
      return [lookups === 1 ? "127.0.0.1" : "10.0.0.1"];
    };
    await download({}, { resolve });
    expect(lookups).toBe(1);
  });

  it("checks the address again after a redirect to the same host", async () => {
    handler = redirect("/next.ics");
    let lookups = 0;
    const resolve = async () => {
      lookups += 1;
      return [lookups === 1 ? "127.0.0.1" : "10.0.0.1"];
    };
    expect((await failure(download({}, { resolve }))).code).toBe("address-not-allowed");
    expect(requests).toHaveLength(1);
  });

  it("refuses this machine using the real resolver", async () => {
    const error = await failure(downloadCalendar("https://localhost/secret.ics"));
    expect(error.code).toBe("address-not-allowed");
  });
});

describe("redirects", () => {
  it("follows them to an allowed host", async () => {
    handler = (request, response) =>
      request.headers.host === "other.example"
        ? response.end("moved")
        : redirect("https://other.example/b.ics?x=1", 307)(request, response);
    expect(await download()).toBe("moved");
    expect(requests.map((r) => r.host + r.path)).toEqual([
      "feeds.example/calendar.ics?token=secret-token",
      "other.example/b.ics?x=1",
    ]);
  });

  it.each([
    "http://feeds.example/a.ics",
    "https://169.254.169.254/latest/meta-data",
    "https://feeds.example:8443/",
    "file:///etc/passwd",
    "//user:password@other.example/",
  ])("refuses one to %s", async (location) => {
    handler = redirect(location);
    expect((await failure(download())).code).toBe("invalid-url");
    expect(requests).toHaveLength(1);
  });

  it("asks about every host before looking it up", async () => {
    handler = redirect("https://other.example/b.ics");
    const error = await failure(download({ allowHost: (host) => host === "feeds.example" }));
    expect(error).toMatchObject({ code: "host-not-allowed", retryable: false });
    expect(resolved).toEqual(["feeds.example"]);
  });

  it("stops after the limit", async () => {
    handler = redirect("/again.ics");
    expect((await failure(download({ maxRedirects: 2 }))).code).toBe("too-many-redirects");
    expect(requests).toHaveLength(3);
  });

  it("treats one without a destination as an error", async () => {
    handler = (_request, response) => response.writeHead(302).end();
    expect(await failure(download())).toMatchObject({ code: "http-status", httpStatus: 302 });
  });
});

describe("responses", () => {
  it("returns the text", async () => {
    expect(await download()).toBe("calendar text é");
  });

  it.each([
    [404, false],
    [401, false],
    [410, false],
    [204, false],
    [206, false],
    [304, false],
    [429, true],
    [500, true],
    [503, true],
  ])("status %i is a failure (retryable: %s)", async (status, retryable) => {
    handler = (_request, response) => response.writeHead(status).end();
    expect(await failure(download())).toMatchObject({
      code: "http-status",
      httpStatus: status,
      retryable,
    });
  });

  it.each([
    ["120", 120_000],
    ["99999999", 86_400_000],
    ["Thu, 01 Jan 1970 00:00:00 GMT", 0],
    ["soon", undefined],
  ])("reads Retry-After %s", async (value, expected) => {
    handler = (_request, response) => response.writeHead(429, { "Retry-After": value }).end();
    expect((await failure(download())).retryAfterMs).toBe(expected);
  });

  it("refuses a body that is declared too large, without reading it", async () => {
    handler = (_request, response) => {
      response.writeHead(200, { "Content-Length": 5_000 });
      response.write("a");
    };
    expect((await failure(download({ maxBytes: 100 }))).code).toBe("too-large");
  });

  it("stops an endless body at the limit", async () => {
    let sent = 0;
    handler = (_request, response) => {
      const more = () => {
        while (!response.destroyed && response.write("a".repeat(10_000))) sent += 10_000;
        if (!response.destroyed) response.once("drain", more);
      };
      more();
    };
    expect((await failure(download({ maxBytes: 50_000 }))).code).toBe("too-large");
    expect(sent).toBeLessThan(20_000_000);
  });

  it.each([
    ["with a length", { "Content-Length": "1000" }],
    ["in chunks", {}],
  ])("notices a body cut short (%s)", async (_name, headers) => {
    handler = (_request, response) => {
      response.writeHead(200, headers);
      response.write("BEGIN:VCALENDAR", () => response.socket?.destroy());
    };
    expect(await failure(download())).toMatchObject({ code: "cut-short", retryable: true });
  });

  it("refuses a compressed body it did not ask for", async () => {
    handler = (_request, response) =>
      response.writeHead(200, { "Content-Encoding": "gzip" }).end("x");
    expect((await failure(download())).code).toBe("unsupported-encoding");
  });
});

describe("time and trust", () => {
  it.each<[string, Handler]>([
    ["never answers", () => {}],
    ["stops halfway", (_request, response) => void response.write("BEGIN")],
    ["redirects slowly", (q, r) => void setTimeout(() => redirect("/again.ics")(q, r), 60)],
  ])("gives up on a server that %s", async (_name, behaviour) => {
    handler = behaviour;
    const started = performance.now();
    const error = await failure(download({ timeoutMs: 150, maxRedirects: 100 }));
    expect(error).toMatchObject({ code: "timeout", retryable: true });
    expect(performance.now() - started).toBeLessThan(1_500);
  });

  it("gives up on a name lookup that never ends", async () => {
    const resolve = () => new Promise<string[]>(() => {});
    expect((await failure(download({ timeoutMs: 100 }, { resolve }))).code).toBe("timeout");
  });

  it.each<[string, Handler]>([
    ["before an answer", () => {}],
    ["halfway through one", (_request, response) => void response.write("BEGIN")],
  ])("can be cancelled %s", async (_name, behaviour) => {
    handler = behaviour;
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect((await failure(download({ signal: stop.signal }))).code).toBe("cancelled");
  });

  it("reports a failed lookup", async () => {
    const resolve = () => Promise.reject(new Error("ENOTFOUND feeds.example"));
    expect((await failure(download({}, { resolve }))).code).toBe("network");
  });

  it("refuses a certificate it cannot verify, even when Node is told to accept any", async () => {
    const { ca: _ca, ...untrusted } = network;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      expect((await failure(downloadCalendar(LINK, {}, untrusted))).code).toBe("network");
      expect(requests).toEqual([]);
    } finally {
      delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    }
  });

  it("refuses a certificate for another host", async () => {
    const link = "https://wrong.example/secret.ics";
    expect((await failure(download({}, {}, link))).code).toBe("network");
  });
});
