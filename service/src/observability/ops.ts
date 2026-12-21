/**
 * The operations port: `/healthz`, `/readyz` and `/metrics` for a platform
 * and for Prometheus, on a port of its own (`METRICS_PORT`) that is never the
 * one the API serves clients on. Both processes have one, so they are watched
 * the same way, and the worker, which serves no clients, still has probes.
 *
 * Plain `node:http`: three fixed routes, no body, no parameters.
 */

import { createServer, type Server } from "node:http";
import type { Registry } from "./metrics.js";

export interface OpsChecks {
  /** The process is doing its job. False means: restart me. */
  readonly live: () => boolean;
  /** The process can do work now. False means: send me nothing for a while. */
  readonly ready: () => boolean | Promise<boolean>;
  readonly registry: Registry;
}

export function opsServer(checks: OpsChecks): Server {
  return createServer((request, response) => {
    const answer = (status: number, type: string, body: string) => {
      response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      response.end(request.method === "HEAD" ? undefined : body);
    };
    const json = (status: number, ok: boolean) =>
      answer(status, "application/json", JSON.stringify({ status: ok ? "ok" : "unavailable" }));

    if (request.method !== "GET" && request.method !== "HEAD") {
      answer(405, "text/plain", "Method not allowed\n");
      return;
    }
    // The path alone: a query string changes nothing here.
    const path = (request.url ?? "/").split("?")[0];
    const handle = async () => {
      switch (path) {
        case "/healthz": {
          const ok = checks.live();
          return json(ok ? 200 : 503, ok);
        }
        case "/readyz": {
          // A check that throws, even at once, means "not ready", never a 500.
          const ok = await Promise.resolve()
            .then(() => checks.ready())
            .catch(() => false);
          return json(ok ? 200 : 503, ok);
        }
        case "/metrics":
          return answer(200, checks.registry.contentType, await checks.registry.metrics());
        default:
          return answer(404, "text/plain", "Not found\n");
      }
    };
    handle().catch(() => {
      if (!response.headersSent) answer(500, "text/plain", "Error\n");
      else response.destroy();
    });
  });
}

/** Listens, and resolves once listening. */
export function listen(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
