/**
 * `npm run migrate`: brings the database up to date, then exits. Run once per
 * release, before the new processes start, never by every process at start.
 */

import { withSecretFiles } from "./config.js";
import { migrate } from "./db/migrations.js";
import { createPool, databaseUrl } from "./db/pool.js";
import { describeFailure } from "./errors.js";

try {
  const env = withSecretFiles(process.env);
  const pool = createPool(databaseUrl(env), { max: 1, statementTimeoutMs: 0 });
  try {
    const applied = await migrate(pool);
    console.log(applied.length === 0 ? "Already up to date." : `Applied ${applied.join(", ")}.`);
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(describeFailure(error));
  process.exitCode = 1;
}
