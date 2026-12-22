import { defineConfig } from "vitest/config";

/** The library benchmarks: `npm run bench:library`. Not part of `npm test`. */
export default defineConfig({
  test: {
    include: ["bench/**/*.bench.ts"],
    testTimeout: 120_000,
  },
});
