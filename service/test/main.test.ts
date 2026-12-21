/** The real process, built: exit codes and signals cannot be pretended here. */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { hashToken, newToken } from "../src/api/tokens.js";
import { ConfigError } from "../src/config.js";
import { migrate } from "../src/db/migrations.js";
import { describeFailure } from "../src/errors.js";
import { freshDatabase } from "./support/db.js";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

/** `preload` runs first, in the same process, as Node's `--import` does it. */
function run(env: Record<string, string>, preload?: string) {
  const args = preload ? ["--import", `data:text/javascript,${encodeURIComponent(preload)}`] : [];
  const child = spawn(process.execPath, [...args, MAIN], {
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const exited = once(child, "exit").then(([code]) => code as number | null);
  return { child, exited, output: () => output };
}

/** Everything the service needs to start, on a migrated database of its own. */
let ready: Record<string, string>;
const token = newToken();
beforeAll(async () => {
  const { pool, url } = await freshDatabase();
  await migrate(pool);
  ready = {
    DATABASE_URL: url,
    LINK_KEYS: `1:${randomBytes(32).toString("base64")}`,
    API_TOKEN_HASHES: hashToken(token),
    LOG_LEVEL: "silent",
    // No operations port, unless a test asks for one: tests run side by side.
    METRICS_PORT: "0",
  };
});

const waitForOutput = async (read: () => string, text: string, child: ChildProcess) => {
  for (let i = 0; i < 100 && !read().includes(text) && child.exitCode === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(read()).toContain(text);
};

describe("the built service", () => {
  it("serves, and exits 0 on SIGTERM", async () => {
    const port = await freePort();
    const { child, exited, output } = run({ ...ready, PORT: String(port) });
    await waitForOutput(output, "Listening on 127.0.0.1", child);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    const sources = await fetch(`http://127.0.0.1:${port}/v1/sources`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(sources.status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/v1/sources`)).status).toBe(401);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });

  it("exits 0 on SIGTERM soon, also with an idle keep-alive connection open", async () => {
    const port = await freePort();
    const { child, exited, output } = run({ ...ready, PORT: String(port) });
    await waitForOutput(output, "Listening on 127.0.0.1", child);
    // A client that keeps its connection open after an answer, as browsers and
    // load balancers do. Node would otherwise wait up to 72 s for it.
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n");
    await once(socket, "data");
    const started = Date.now();
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
    expect(Date.now() - started).toBeLessThan(2_000);
    socket.destroy();
  });

  it("exits 1 on a bad setting, naming it but not its value", async () => {
    const { exited, output } = run({ ...ready, PORT: "s3cret-looking-value" });
    expect(await exited).toBe(1);
    expect(output()).toContain("PORT");
    expect(output()).not.toContain("s3cret-looking-value");
  });

  it("exits 1 with only the code when the port is taken", async () => {
    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    const { port } = taken.address() as { port: number };
    const { exited, output } = run({ ...ready, PORT: String(port) });
    expect(await exited).toBe(1);
    taken.close();
    expect(output().trim()).toBe("The service stopped on an error (EADDRINUSE).");
  });

  it("serves metrics on its operations port only, and exits 1 if that port is taken", async () => {
    const port = await freePort();
    const metricsPort = await freePort();
    const { child, exited, output } = run({
      ...ready,
      PORT: String(port),
      METRICS_PORT: String(metricsPort),
    });
    await waitForOutput(output, "Listening on 127.0.0.1", child);
    await fetch(`http://127.0.0.1:${port}/v1/sources`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const ops = `http://127.0.0.1:${metricsPort}`;
    expect((await fetch(`${ops}/readyz`)).status).toBe(200);
    const text = await (await fetch(`${ops}/metrics`)).text();
    expect(text).toContain('rental_sync_build_info{component="api"');
    expect(text).toContain(
      'rental_sync_http_requests_total{method="GET",route="/v1/sources",status="200"} 1',
    );
    expect(text).toContain("rental_sync_database_up 1");
    // Never on the port clients use.
    expect((await fetch(`http://127.0.0.1:${port}/metrics`)).status).toBe(404);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);

    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    const second = run({
      ...ready,
      PORT: String(await freePort()),
      METRICS_PORT: String((taken.address() as { port: number }).port),
    });
    expect(await second.exited).toBe(1);
    taken.close();
    expect(second.output()).toContain("The service stopped on an error (EADDRINUSE).");
  });
});

describe("starting without what it needs", () => {
  it.each(["DATABASE_URL", "LINK_KEYS", "API_TOKEN_HASHES"])(
    "exits 1 without %s, naming it",
    async (name) => {
      const env: Record<string, string> = { ...ready, PORT: "1" };
      delete env[name];
      const { exited, output } = run(env);
      expect(await exited).toBe(1);
      expect(output()).toContain(name);
      expect(output()).not.toContain("Listening");
    },
  );

  it("refuses a database that is not migrated, and stops cleanly", async () => {
    const { url } = await freshDatabase();
    const { exited, output } = run({ ...ready, DATABASE_URL: url, PORT: "1" });
    expect(await exited).toBe(1);
    expect(output()).toMatch(/migrat/i);
    expect(output()).not.toContain(url);
  });
});

describe("an error that nothing caught", () => {
  const link = "https://calendar.example.com/s3cret-token/private.ics";

  // Thrown or rejected once the service is listening, from outside its code,
  // with a message that holds a calendar link, as a library error one day might.
  // It waits for "Listening" rather than a fixed time: starting takes longer
  // on a slow machine, and a fixed delay once fired before it.
  const once = (failure: string) =>
    `const log = console.log; console.log = (...a) => { log(...a);
       if (String(a[0]).startsWith("Listening")) setTimeout(() => { ${failure} }, 0); };`;
  it.each([
    ["a thrown error", once(`throw new Error("read ${link}")`)],
    ["a rejected promise", once(`Promise.reject(new Error("read ${link}"))`)],
  ])("ends the process with code 1 and prints neither message nor stack: %s", async (_, code) => {
    const port = await freePort();
    const { exited, output } = run({ ...ready, PORT: String(port) }, code);
    expect(await exited).toBe(1);
    expect(output()).toContain("Listening on");
    expect(output()).toContain("The service stopped on an error.");
    expect(output()).not.toContain("s3cret-token");
    expect(output()).not.toContain("calendar.example.com");
    expect(output()).not.toMatch(/\bat \S+ \(|\.js:\d+/);
  });
});

describe("describeFailure", () => {
  it("never repeats an error's message, which may hold a calendar link", () => {
    const link = "https://calendar.example.com/private-token.ics";
    expect(describeFailure(new Error(`could not read ${link}`))).toBe(
      "The service stopped on an error.",
    );
    expect(describeFailure(Object.assign(new Error(link), { code: link }))).not.toContain(link);
    expect(describeFailure(null)).toBe("The service stopped on an error.");
    expect(describeFailure(new ConfigError("PORT must be…"))).toBe("PORT must be…");
  });
});
