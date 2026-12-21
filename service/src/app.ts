/** The HTTP application, without listening, so tests can call it directly. */

import Fastify, { type FastifyInstance } from "fastify";

export function buildApp(): FastifyInstance {
  const app = Fastify({
    // Off until milestone 4. Fastify's default request log prints whole URLs,
    // and later some URLs hold tokens.
    logger: false,
    // While closing, new requests get 503, so a load balancer moves on.
    return503OnClosing: true,
  });

  // Liveness: the process answers. It checks nothing else, so a platform does
  // not restart every process when the database is slow. Readiness comes later.
  app.get("/healthz", async () => ({ status: "ok" }));

  return app;
}
