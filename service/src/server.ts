/** Starts the API: reads the settings, listens, and stops cleanly on SIGTERM. */

import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import type { Config } from "./config.js";

export interface Process {
  on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown;
}

export interface ServeOptions {
  readonly signals?: Process;
  readonly exit?: (code: number) => void;
  readonly print?: (line: string) => void;
  /** The app to serve. Default: health only. */
  readonly build?: () => FastifyInstance | Promise<FastifyInstance>;
}

/**
 * Listens, and on SIGTERM or SIGINT stops taking requests, lets the open ones
 * finish, and exits 0. If that takes longer than `shutdownMs`, it exits 1,
 * because a platform will kill the process soon anyway. Further signals during
 * the stop are ignored, so a wrapper that sends SIGTERM twice cannot cut it short.
 */
export async function serve(config: Config, options: ServeOptions = {}): Promise<FastifyInstance> {
  const { signals = process, exit = process.exit, print = console.log, build = buildApp } = options;
  const app = await build();
  let stopping = false;
  // A request that is still running when the stop begins holds its connection
  // open for the keep-alive time (72 s) after it is answered, which would hold
  // up the stop as well. Closing the connection with the answer ends it at once.
  app.addHook("onSend", async (_request, reply) => {
    if (stopping) reply.header("connection", "close");
  });
  try {
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    // Closing runs the app's own clean-up, such as ending its database pool,
    // which would otherwise keep the process alive.
    await app.close().catch(() => {});
    throw error;
  }
  print(`Listening on ${config.host}:${(app.server.address() as { port: number }).port}`);

  const stop = () => {
    if (stopping) return;
    stopping = true;
    // Not unref'd: if closing ever hung with nothing else running, the process
    // would otherwise end with code 0, as if all had gone well.
    const timer = setTimeout(() => exit(1), config.shutdownMs);
    app.close().then(
      () => {
        clearTimeout(timer);
        exit(0);
      },
      () => {
        clearTimeout(timer);
        exit(1);
      },
    );
  };
  signals.on("SIGTERM", stop);
  signals.on("SIGINT", stop);
  return app;
}
