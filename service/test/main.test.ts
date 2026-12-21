/** The real process, built: exit codes and signals cannot be pretended here. */

import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigError } from "../src/config.js";
import { describeFailure } from "../src/errors.js";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

function run(env: Record<string, string>) {
  const child = spawn(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? "", ...env } });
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

const waitForOutput = async (read: () => string, text: string, child: ChildProcess) => {
  for (let i = 0; i < 100 && !read().includes(text) && child.exitCode === null; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(read()).toContain(text);
};

describe("the built service", () => {
  it("serves, and exits 0 on SIGTERM", async () => {
    const port = await freePort();
    const { child, exited, output } = run({ PORT: String(port) });
    await waitForOutput(output, "Listening on 127.0.0.1", child);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    child.kill("SIGTERM");
    expect(await exited).toBe(0);
  });

  it("exits 1 on a bad setting, naming it but not its value", async () => {
    const { exited, output } = run({ PORT: "s3cret-looking-value" });
    expect(await exited).toBe(1);
    expect(output()).toContain("PORT");
    expect(output()).not.toContain("s3cret-looking-value");
  });

  it("exits 1 with only the code when the port is taken", async () => {
    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    const { port } = taken.address() as { port: number };
    const { exited, output } = run({ PORT: String(port) });
    expect(await exited).toBe(1);
    taken.close();
    expect(output().trim()).toBe("The service stopped on an error (EADDRINUSE).");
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
