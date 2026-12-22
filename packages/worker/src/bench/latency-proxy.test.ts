import { connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createDelayLine, startLatencyProxy, type LatencyProxy } from "./latency-proxy.ts";

function manualSchedule(): {
  readonly schedule: (action: () => void, delayMs: number) => void;
  advance(ms: number): void;
} {
  let now = 0;
  const due: { readonly at: number; readonly action: () => void }[] = [];
  return {
    schedule: (action, delayMs) => {
      due.push({ at: now + delayMs, action });
    },
    advance(ms) {
      now += ms;
      while (due[0] !== undefined && due[0].at <= now) {
        due.shift()?.action();
      }
    },
  };
}

describe("createDelayLine", () => {
  it("holds every action for the delay counted from its own arrival", () => {
    const clock = manualSchedule();
    const delay = createDelayLine(5, clock.schedule);
    const ran: string[] = [];

    delay(() => ran.push("first"));
    clock.advance(3);
    delay(() => ran.push("second"));
    clock.advance(1);
    expect(ran).toEqual([]);
    clock.advance(1);
    expect(ran).toEqual(["first"]);
    clock.advance(3);
    expect(ran).toEqual(["first", "second"]);
  });

  it("releases a burst together instead of adding the delays up", () => {
    const clock = manualSchedule();
    const delay = createDelayLine(5, clock.schedule);
    const ran: number[] = [];

    for (let index = 0; index < 4; index += 1) {
      delay(() => ran.push(index));
    }
    clock.advance(5);

    expect(ran).toEqual([0, 1, 2, 3]);
  });

  it("runs an action at once without a delay", () => {
    const ran: string[] = [];
    createDelayLine(0, () => {
      throw new Error("nothing may be scheduled");
    })(() => ran.push("now"));
    expect(ran).toEqual(["now"]);
  });
});

describe("startLatencyProxy", () => {
  let server: Server | undefined;
  let proxy: LatencyProxy | undefined;

  afterEach(async () => {
    await proxy?.close();
    server?.close();
  });

  async function connectTo(handler: (socket: Socket) => void): Promise<Socket> {
    const upstream = createServer({ allowHalfOpen: true }, handler);
    server = upstream;
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    proxy = await startLatencyProxy({ host: "127.0.0.1", port, oneWayDelayMs: 1 });
    return connect({ host: "127.0.0.1", port: proxy.port, allowHalfOpen: true });
  }

  function readAll(socket: Socket): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => chunks.push(chunk));
      socket.on("end", () => {
        resolve(Buffer.concat(chunks));
      });
      socket.on("error", reject);
    });
  }

  it("carries a large payload both ways complete and in order", async () => {
    const client = await connectTo((socket) => socket.pipe(socket));
    const payload = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251));

    client.end(payload);

    expect((await readAll(client)).equals(payload)).toBe(true);
  });

  it("delivers what the server wrote before it closed the connection", async () => {
    const client = await connectTo((socket) => {
      socket.end("goodbye");
    });
    expect((await readAll(client)).toString()).toBe("goodbye");
    client.end();
  });
});
