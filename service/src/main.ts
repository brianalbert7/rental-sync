/**
 * The process's entry point. Kept apart from `server.ts` so that importing the
 * server never starts one, and starting needs no check of how it was called.
 */

import { loadConfig } from "./config.js";
import { describeFailure } from "./errors.js";
import { serve } from "./server.js";

// Node's own report of an uncaught error prints its message and stack.
const crash = (error: unknown) => {
  console.error(describeFailure(error));
  process.exit(1);
};
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

try {
  await serve(loadConfig(process.env));
} catch (error) {
  console.error(describeFailure(error));
  process.exitCode = 1;
}
