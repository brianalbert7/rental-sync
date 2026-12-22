import { defineConfig } from "vitest/config";

// The Docker Compose lab, end to end. It needs the lab up first:
//   docker compose --profile grafana up --build --wait && npm run lab:test
export default defineConfig({
  test: {
    include: ["test-lab/**/*.test.ts"],
    // One lab, shared, in order.
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 300_000,
  },
});
