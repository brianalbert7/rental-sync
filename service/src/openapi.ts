/**
 * `npm run openapi`: writes the API's OpenAPI document to openapi.json, so a
 * change to the API shows in review as a change to that file. A test fails
 * when the two differ. Needs no database: the document comes from the routes.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ApiDeps } from "./api/routes.js";
import { buildApp } from "./app.js";

export async function openApiDocument(): Promise<unknown> {
  // Routes are only described here, never called, so nothing behind them is needed.
  const unused = { keys: { derive: () => Buffer.alloc(32) } } as unknown as ApiDeps;
  const app = await buildApp({ api: { ...unused, migrations: [] } });
  await app.ready();
  const document = app.swagger();
  await app.close();
  return document;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = fileURLToPath(new URL("../openapi.json", import.meta.url));
  writeFileSync(file, `${JSON.stringify(await openApiDocument(), null, 2)}\n`);
  console.log("Wrote openapi.json.");
}
