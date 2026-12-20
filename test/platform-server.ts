/** Serves calendars over HTTPS on this machine, with every kind of trouble a site can give. Tests only. */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CalendarInput, CalendarUnavailable } from "../src/index.js";
import { type DownloadOptions, downloadCalendar, type Network } from "../src/node/download.js";
import type { Answer } from "./platform.js";

export type Trouble =
  | "no-answer"
  | "server-error"
  | "not-found"
  | "redirect-without-encryption"
  | "redirect-to-private-address"
  | "too-large"
  | "connection-lost";

export class CalendarServer {
  readonly #calendars = new Map<string, () => Answer>();
  readonly trouble = new Map<string, Trouble>();
  /** How often each calendar was asked for. */
  readonly fetches = new Map<string, number>();

  private constructor(
    private readonly network: Network,
    readonly close: () => Promise<void>,
    onRequest: (listener: (name: string, response: ServerResponse) => void) => void,
  ) {
    onRequest((name, response) => this.#answer(name, response));
  }

  static async start(): Promise<CalendarServer> {
    const dir = mkdtempSync(join(tmpdir(), "rental-sync-platform-"));
    const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
    execFileSync(
      "openssl",
      [
        ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=test"],
        ...["-addext", "subjectAltName=DNS:calendars.example,DNS:inside.example"],
        ...["-keyout", key, "-out", cert],
      ],
      { stdio: "ignore" },
    );
    const tls = { key: readFileSync(key), cert: readFileSync(cert, "utf8") };
    rmSync(dir, { recursive: true });

    let listener: (name: string, response: ServerResponse) => void = () => {};
    const server = createServer(tls, (request, response) =>
      listener(/^\/([a-z-]+)\.ics$/.exec(request.url ?? "")?.[1] ?? "", response),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const network: Network = {
      resolve: async (host) => [host === "inside.example" ? "10.0.0.1" : "127.0.0.1"],
      allowAddress: (address) => address === "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      ca: tls.cert,
    };
    const close = () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      });
    return new CalendarServer(network, close, (next) => {
      listener = next;
    });
  }

  /** Publishes a calendar. The text is made again at every request. */
  publish(name: string, text: () => Answer): void {
    this.#calendars.set(name, text);
  }

  /** The address as our side reads it: with the library's own download and checks. */
  input(name: string, options: DownloadOptions = {}): CalendarInput {
    const link = `https://calendars.example/${name}.ics`;
    return { read: () => downloadCalendar(link, options, this.network) };
  }

  /** The address as a booking site reads it: a text, or the status of an error. */
  async fetch(name: string): Promise<Answer> {
    try {
      return await this.input(name).read();
    } catch (error) {
      if (error instanceof CalendarUnavailable) return error.httpStatus ?? 503;
      throw error;
    }
  }

  #answer(name: string, response: ServerResponse): void {
    this.fetches.set(name, (this.fetches.get(name) ?? 0) + 1);
    switch (this.trouble.get(name)) {
      case "no-answer":
        return;
      case "server-error":
        response.writeHead(503).end();
        return;
      case "not-found":
        response.writeHead(404).end();
        return;
      case "redirect-without-encryption":
        response.writeHead(302, { Location: "http://calendars.example/a.ics" }).end();
        return;
      case "redirect-to-private-address":
        response.writeHead(302, { Location: "https://inside.example/a.ics" }).end();
        return;
      case "too-large":
        response.writeHead(200).end("x".repeat(2_000_001));
        return;
      case "connection-lost":
        response.writeHead(200, { "Content-Length": "5000" });
        response.write("BEGIN:VCALENDAR\r\n", () => response.destroy());
        return;
    }
    const answer = this.#calendars.get(name)?.() ?? 404;
    if (typeof answer === "number") response.writeHead(answer).end();
    else response.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" }).end(answer);
  }
}
