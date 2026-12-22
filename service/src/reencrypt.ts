/**
 * `npm run reencrypt`: after adding a new key to `LINK_KEYS`, encrypts every
 * link with it. Then the old key can be removed.
 */

import { withSecretFiles } from "./config.js";
import { assertSchemaCurrent } from "./db/migrations.js";
import { createPool, databaseUrl } from "./db/pool.js";
import { reencryptLinks } from "./db/sources.js";
import { describeFailure } from "./errors.js";
import { Keyring } from "./links.js";

try {
  const env = withSecretFiles(process.env);
  const keys = Keyring.fromEnv(env.LINK_KEYS);
  const pool = createPool(databaseUrl(env), { max: 1 });
  try {
    await assertSchemaCurrent(pool);
    const changed = await reencryptLinks(pool, keys);
    console.log(`Encrypted ${changed} link(s) with key version ${keys.current}.`);
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(describeFailure(error));
  process.exitCode = 1;
}
