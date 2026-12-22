import { defineConfig } from "vitest/config";

/**
 * Load runs and fault drills against the running Docker lab: `npm run
 * lab:bench`. Slow on purpose (about 15 minutes), so never part of `npm test`.
 */
export default defineConfig({
  test: {
    include: ["bench/lab/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 30 * 60_000,
    hookTimeout: 60_000,
  },
});
