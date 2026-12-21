import { EventEmitter } from "node:events";
import { connect } from "node:net";
import { normalizeFeedUrl } from "rental-sync/fetch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { serve } from "../src/server.js";

const config: Config = {
  host: "127.0.0.1",
  port: 1,
  shutdownMs: 2_000,
  logLevel: "silent",
  metrics: { host: "127.0.0.1", port: 0 },
};
const open: { close(): Promise<unknown> }[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
});

/** Listens on a free port, with a pretend process to send signals to. */
async function start(shutdownMs = config.shutdownMs) {
  const signals = new EventEmitter();
  const exit = vi.fn<(code: number) => void>();
  const lines: string[] = [];
  const app = await serve(
    { ...config, port: 0, shutdownMs },
    { signals, exit, print: (line) => lines.push(line) },
  );
  open.push(app);
  const { port } = app.server.address() as { port: number };
  return { app, signals, exit, lines, url: `http://127.0.0.1:${port}` };
}

describe("buildApp", () => {
  it("answers /healthz", async () => {
    const response = await (await buildApp()).inject({ method: "GET", url: "/healthz" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok" });
  });

  it("answers 404 for anything else", async () => {
    const response = await (await buildApp()).inject({ method: "GET", url: "/sources" });
    expect(response.statusCode).toBe(404);
  });
});

describe("serve", () => {
  it("listens on the address it was given, over real HTTP", async () => {
    const { lines, url } = await start();
    const response = await fetch(`${url}/healthz`);
    expect(response.status).toBe(200);
    expect(lines).toEqual([`Listening on 127.0.0.1:${new URL(url).port}`]);
  });

  it("stops on SIGTERM and exits 0", async () => {
    const { app, signals, exit } = await start();
    signals.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(app.server.listening).toBe(false);
  });

  it("stops once, however many signals arrive, and a second SIGTERM does not cut it short", async () => {
    const { signals, exit } = await start();
    signals.emit("SIGTERM");
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(exit.mock.calls).toEqual([[0]]);
  });

  /** A server with a /slow route that answers when told to. */
  async function startSlow(shutdownMs: number) {
    let finish = () => {};
    let started = () => {};
    const slow = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    const build = async () => {
      const app = await buildApp();
      app.get("/slow", async () => {
        started();
        await slow;
        return "done";
      });
      return app;
    };
    const signals = new EventEmitter();
    const exit = vi.fn<(code: number) => void>();
    const app = await serve(
      { ...config, port: 0, shutdownMs },
      { signals, exit, print: () => {}, build },
    );
    open.push(app);
    const { port } = app.server.address() as { port: number };
    const closed = new Promise((resolve) => app.server.once("close", resolve));
    const pending = fetch(`http://127.0.0.1:${port}/slow`);
    await reached;
    return { app, port, signals, exit, finish, pending, closed };
  }

  it("lets a request in progress finish, then exits 0", async () => {
    const { app, port, signals, exit, finish, pending, closed } = await startSlow(2_000);
    signals.emit("SIGTERM");

    // New connections are refused while the stop is under way. Closing first
    // runs the app's own clean-up, so wait until it has stopped listening: a
    // connection made before then is accepted, then reset.
    await vi.waitFor(() => expect(app.server.listening).toBe(false));
    const refused = await new Promise((resolve) => {
      const socket = connect(port, "127.0.0.1");
      socket.once("connect", () => resolve("accepted"));
      socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
    });
    expect(refused).toBe("ECONNREFUSED");

    finish();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("done");
    // Its connection ends with the answer, not 72 s later when it would time out.
    expect(response.headers.get("connection")).toBe("close");
    await closed;
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(exit.mock.calls).toEqual([[0]]);
  });

  it("exits 1 if stopping takes longer than allowed", async () => {
    const { signals, exit, finish, pending } = await startSlow(100);
    signals.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    // Only because exit is pretend here: let the request end so the test can.
    finish();
    await pending;
  });
});

describe("the library", () => {
  it("is used through its package, as any host would use it", () => {
    expect(normalizeFeedUrl("webcal://calendar.example.com/stay.ics")).toBe(
      "https://calendar.example.com/stay.ics",
    );
  });
});
