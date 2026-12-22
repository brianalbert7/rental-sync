/** A TCP proxy in front of Postgres, for taking the database away from one pool. */

import { createServer, type Server, Socket } from "node:net";

/**
 * A TCP proxy in front of Postgres, so a test can take the database away from
 * one pool and give it back, without stopping the server the other tests use.
 */
export async function proxyTo(target: string) {
  const url = new URL(target);
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  let port = 0;
  let stalled = false;
  const start = async () => {
    server = createServer((client) => {
      sockets.add(client);
      client.on("error", () => {});
      client.on("close", () => sockets.delete(client));
      // A stalled network: the connection is taken, and nothing ever comes back.
      if (stalled) return;
      const upstream = new Socket();
      upstream.connect(Number(url.port), url.hostname);
      client.pipe(upstream).pipe(client);
      for (const socket of [upstream]) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
      }
    });
    await new Promise<void>((resolve) => (server as Server).listen(port, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  };
  await start();
  const through = new URL(target);
  through.hostname = "127.0.0.1";
  through.port = String(port);
  return {
    url: through.href,
    /** The database is gone: open connections drop, new ones are refused. */
    cut: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    },
    restore: start,
    /** The network stalls: nothing is refused or reset, nothing more arrives. */
    stall: () => {
      stalled = true;
      for (const socket of sockets) {
        socket.unpipe();
        socket.pause();
      }
    },
  };
}
