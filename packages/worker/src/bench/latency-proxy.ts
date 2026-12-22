import { createServer, connect, type Socket } from "node:net";
import { Worker } from "node:worker_threads";

/**
 * Runs `action` once, `delayMs` milliseconds from now.
 */
export type Schedule = (action: () => void, delayMs: number) => void;

const scheduleWithTimer: Schedule = (action, delayMs) => {
  setTimeout(action, delayMs);
};

/**
 * Returns a function that runs each action it is given `delayMs` after it was
 * given, in the order given. Every action waits its own delay from its own
 * arrival, so a burst arrives together, `delayMs` late, as on a longer wire.
 * Without a delay an action runs at once.
 */
export function createDelayLine(
  delayMs: number,
  schedule: Schedule = scheduleWithTimer,
): (action: () => void) => void {
  if (delayMs <= 0) {
    return (action) => {
      action();
    };
  }
  const waiting: (() => void)[] = [];
  return (action) => {
    waiting.push(action);
    schedule(() => {
      waiting.shift()?.();
    }, delayMs);
  };
}

/**
 * A TCP proxy that adds a fixed delay in each direction.
 */
export interface LatencyProxy {
  /** The port of `127.0.0.1` clients connect to. */
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Where a latency proxy forwards to and how long it holds every chunk, in
 * each direction. The delay is a timer, so it is a whole number of
 * milliseconds in practice and at least one when it is not zero.
 */
export interface LatencyProxyOptions {
  readonly host: string;
  readonly port: number;
  readonly oneWayDelayMs: number;
}

function forward(from: Socket, to: Socket, delay: (action: () => void) => void): void {
  from.on("data", (chunk: Buffer) => {
    delay(() => {
      if (!to.destroyed) {
        to.write(chunk);
      }
    });
  });
  from.on("end", () => {
    delay(() => {
      to.end();
    });
  });
  from.on("error", () => {
    to.destroy();
  });
}

/**
 * Starts a `LatencyProxy` in this process. A benchmark uses
 * `startLatencyProxyThread` instead, so the proxy does not wait for the event
 * loop it is meant to slow down.
 */
export async function startLatencyProxy(options: LatencyProxyOptions): Promise<LatencyProxy> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect({ host: options.host, port: options.port, allowHalfOpen: true });
    for (const socket of [client, upstream]) {
      socket.setNoDelay(true);
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    }
    forward(client, upstream, createDelayLine(options.oneWayDelayMs));
    forward(upstream, client, createDelayLine(options.oneWayDelayMs));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the latency proxy has no port");
  }
  return {
    port: address.port,
    async close(): Promise<void> {
      const closed = new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      for (const socket of sockets) {
        socket.destroy();
      }
      await closed;
    },
  };
}

/**
 * Starts a `LatencyProxy` on a thread of its own.
 */
export async function startLatencyProxyThread(options: LatencyProxyOptions): Promise<LatencyProxy> {
  const thread = new Worker(new URL("./latency-proxy-thread.ts", import.meta.url), {
    workerData: options,
  });
  const port = await new Promise<number>((resolve, reject) => {
    thread.once("message", resolve);
    thread.once("error", reject);
  });
  return {
    port,
    async close(): Promise<void> {
      await thread.terminate();
    },
  };
}
