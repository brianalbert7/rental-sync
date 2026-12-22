/** The built migrate and reencrypt commands, as an operator would run them. */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { addSource, readLink } from "../src/db/sources.js";
import { Keyring } from "../src/links.js";
import { freshDatabase } from "./support/db.js";

async function command(name: string, env: Record<string, string>) {
  const file = fileURLToPath(new URL(`../dist/${name}.js`, import.meta.url));
  const child = spawn(process.execPath, [file], { env: { PATH: process.env.PATH ?? "", ...env } });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const [code] = await once(child, "exit");
  return { code: code as number, output: output.trim() };
}

describe("npm run migrate", () => {
  it("brings an empty database up to date, then has nothing to do", async () => {
    const { url } = await freshDatabase();
    expect(await command("migrate", { DATABASE_URL: url })).toEqual({
      code: 0,
      output:
        "Applied 0001_initial.sql, 0002_api.sql, 0003_jobs.sql, 0004_observability.sql, 0005_outbound.sql.",
    });
    expect(await command("migrate", { DATABASE_URL: url })).toEqual({
      code: 0,
      output: "Already up to date.",
    });
  });

  it("never prints the database URL or its password", async () => {
    const password = "pa55word-that-must-stay-hidden";
    const missing = await command("migrate", {});
    expect(missing).toEqual({ code: 1, output: "DATABASE_URL is required." });
    // A port where nothing listens, so the connection is refused.
    const refused = await command("migrate", {
      DATABASE_URL: `postgres://someone:${password}@127.0.0.1:1/nowhere`,
    });
    expect(refused.code).toBe(1);
    expect(refused.output).toBe("The service stopped on an error (ECONNREFUSED).");
    const wrong = await command("migrate", { DATABASE_URL: `mysql://someone:${password}@x/y` });
    expect(wrong).toEqual({ code: 1, output: "DATABASE_URL must start with postgres://." });
  });
});

describe("npm run reencrypt", () => {
  it("moves every link to the newest key", async () => {
    const { pool, url } = await freshDatabase();
    await command("migrate", { DATABASE_URL: url });
    const [one, two] = [randomBytes(32), randomBytes(32)];
    const link = "https://calendar.example.com/feed/abcdef123456.ics";
    await addSource(pool, new Keyring(new Map([[1, one]])), {
      id: "s",
      timeZone: "Europe/Rome",
      link,
    });
    const keys = `1:${one.toString("base64")},2:${two.toString("base64")}`;
    const result = await command("reencrypt", { DATABASE_URL: url, LINK_KEYS: keys });
    expect(result).toEqual({ code: 0, output: "Encrypted 1 link(s) with key version 2." });
    expect(result.output).not.toContain(two.toString("base64").slice(0, 10));
    expect(await readLink(pool, new Keyring(new Map([[2, two]])), "s")).toBe(link);
  });
});
