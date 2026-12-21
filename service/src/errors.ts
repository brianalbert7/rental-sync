/** What may be printed about an error. */

import { ConfigError } from "./config.js";
import { MigrationError } from "./db/migrations.js";
import { LinkUnreadable } from "./links.js";

/**
 * What may be printed about an error: a setting's message, or a code such as
 * EADDRINUSE. Other messages are not known to be free of secrets: errors from
 * reading a calendar can contain its link.
 */
export function describeFailure(error: unknown): string {
  // Messages written here, which hold no secrets.
  if (error instanceof ConfigError || error instanceof MigrationError) return error.message;
  if (error instanceof LinkUnreadable) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  const known = typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : "";
  return `The service stopped on an error${known}.`;
}
