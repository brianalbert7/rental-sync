/**
 * One way to log, for the API and the worker: JSON lines on standard output,
 * one event each, with the same base fields, so a log platform can put both
 * processes side by side.
 *
 * What goes into a line is chosen field by field where it is written. The
 * redaction list below is a second guard, for a field that should never have
 * been there; it is not the reason the logs are safe.
 */

import { readFileSync } from "node:fs";
import { type DestinationStream, type Logger, pino, stdTimeFunctions } from "pino";
import { LinkUnreadable } from "../links.js";

export type { Logger };

/** The service's version, from its package.json. */
export const VERSION: string = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;

/**
 * Field names that would hold a link, a credential or a guest's details,
 * at the top of a line or one level down. Replaced, never printed.
 */
export const REDACTED_FIELDS = [
  "link",
  "url",
  "href",
  "token",
  "authorization",
  "password",
  "summary",
  "description",
  "uid",
  "body",
  "headers",
  "query",
].flatMap((name) => [name, `*.${name}`]);

export interface LoggerOptions {
  readonly level: string;
  /** `api` or `worker`: which process wrote the line. */
  readonly component: "api" | "worker";
  /** Default: standard output. Tests pass a stream to read the lines back. */
  readonly stream?: DestinationStream;
  /** More fields on every line, such as the worker's ID. */
  readonly base?: Readonly<Record<string, string>>;
}

export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: {
        service: "rental-sync-service",
        component: options.component,
        version: VERSION,
        ...options.base,
      },
      timestamp: stdTimeFunctions.isoTime,
      // "info", not 30: readable in any log viewer, and easy to filter on.
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: REDACTED_FIELDS, censor: "[redacted]" },
      // An error's message is not known to be free of secrets: errors from
      // reading a calendar can name its link. Only the class and the code.
      // Fastify's own `req` and `res` serializers print URLs and addresses:
      // nothing of either, where some warning of Fastify's logs one.
      serializers: { err: safeError, req: () => ({}), res: () => ({}) },
      hooks: {
        // pino takes an error's message as the line's `msg` when none is
        // given, as in `log.error(error)` or `log.warn({ err })`: give one.
        logMethod(args, method) {
          const [first, second] = args as unknown[];
          if (first instanceof Error) {
            return method.call(this, { err: first }, typeof second === "string" ? second : "error");
          }
          if (typeof second !== "string" && first && typeof first === "object" && "err" in first) {
            return method.call(this, first as object, "error");
          }
          // No values formatted into a message (`%s`): a few of Fastify's own
          // warnings put the request's URL there. This code never uses them.
          if (typeof first === "string") return method.call(this, first);
          return typeof second === "string"
            ? method.call(this, first as object, second)
            : method.call(this, first as object);
        },
      },
    },
    options.stream,
  );
}

/** A logger that writes nothing: the default where none is given. */
export const silentLogger: Logger = pino({ level: "silent" });

export function safeError(error: unknown): { name: string; code: string } {
  const name = (error as { name?: unknown } | null)?.name;
  return {
    name: typeof name === "string" && /^[A-Za-z]{1,40}$/.test(name) ? name : "Error",
    code: codeOf(error),
  };
}

/** A code that is safe to store and log: never an error's message. */
export function codeOf(error: unknown): string {
  if (error instanceof LinkUnreadable) return "link-unreadable";
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_-]{2,40}$/.test(code)) return code;
  return "error";
}

/**
 * A request ID from the caller, if it is one that is safe to log and store,
 * so a client's own trace can be followed into the service. Anything else is
 * replaced with a new one.
 */
export function requestIdFrom(header: unknown, fresh: () => string): string {
  return typeof header === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(header) ? header : fresh();
}
