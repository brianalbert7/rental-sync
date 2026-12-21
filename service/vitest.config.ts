import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/support/postgres.ts"],
    // Starting a container can take a while the first time.
    hookTimeout: 60_000,
    // The test files share one Postgres, which allows 100 connections. Each
    // file opens pools of its own; four files at a time stay well inside that.
    maxWorkers: 4,
  },
});
