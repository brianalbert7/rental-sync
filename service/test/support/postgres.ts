/**
 * Gives the tests a real Postgres. In CI it is a service container, named by
 * TEST_DATABASE_URL. Locally, without that variable, a throwaway container is
 * started here and removed afterwards. Never point this at a database you keep:
 * the tests create and drop databases in it.
 */

import { execFileSync } from "node:child_process";
import pg from "pg";
import type { TestProject } from "vitest/node";

/** Pinned by digest, as CI pins its actions: a tag can move, a digest cannot. */
export const IMAGE =
  "postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325";

declare module "vitest" {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

export default async function setup(project: TestProject) {
  let url = process.env.TEST_DATABASE_URL;
  let container: string | undefined;
  if (!url) {
    const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
    try {
      container = docker(
        "run",
        "--detach",
        "--rm",
        "--env",
        "POSTGRES_HOST_AUTH_METHOD=trust",
        "--publish",
        "127.0.0.1::5432",
        process.env.TEST_POSTGRES_IMAGE ?? IMAGE,
      );
    } catch {
      throw new Error("The tests need Postgres: start Docker, or set TEST_DATABASE_URL.");
    }
    try {
      const port = docker("port", container, "5432/tcp").split(":").pop();
      url = `postgres://postgres@127.0.0.1:${port}/postgres`;
      await waitFor(url);
    } catch (error) {
      // `--rm` removes a container only once it stops: stop it here.
      execFileSync("docker", ["rm", "--force", container], { stdio: "ignore" });
      throw error;
    }
  } else {
    await waitFor(url);
  }
  project.provide("databaseUrl", url);
  return () => {
    if (container) execFileSync("docker", ["rm", "--force", container], { stdio: "ignore" });
  };
}

async function waitFor(url: string) {
  for (let tries = 0; ; tries++) {
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await client.query("select 1");
      return;
    } catch (error) {
      if (tries > 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      await client.end().catch(() => {});
    }
  }
}
