import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthenticatedNamespace } from "../api-keys.ts";
import { createAuthGate, type AuthGate } from "./auth-gate.ts";

interface Answer {
  status?: number;
  headers?: Record<string, unknown>;
}

const IDENTITY = { namespaceId: "ns", namespace: "default" } as AuthenticatedNamespace;

function requestFrom(address: string, token?: string): IncomingMessage {
  return {
    socket: { remoteAddress: address },
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  } as unknown as IncomingMessage;
}

function recorder(): { answer: Answer; response: ServerResponse } {
  const answer: Answer = {};
  const response = {
    writeHead(status: number, headers: Record<string, unknown>) {
      answer.status = status;
      answer.headers = headers;
    },
    end: () => undefined,
  } as unknown as ServerResponse;
  return { answer, response };
}

describe("createAuthGate", () => {
  let now: number;
  let lookups: number;
  let gate: AuthGate;

  beforeEach(() => {
    now = 1000;
    lookups = 0;
    gate = createAuthGate(
      {
        authenticate: (token) => {
          lookups += 1;
          return Promise.resolve(token === "good" ? IDENTITY : undefined);
        },
      },
      { nowMs: () => now, maxFailures: 2, windowMs: 10_000 },
    );
  });

  async function statusOf(address: string, token?: string): Promise<number | undefined> {
    const { answer, response } = recorder();
    await gate.authenticate(requestFrom(address, token), response);
    return answer.status;
  }

  it("returns the namespace of a valid key and answers nothing", async () => {
    const { answer, response } = recorder();
    expect(await gate.authenticate(requestFrom("a", "good"), response)).toBe(IDENTITY);
    expect(answer.status).toBeUndefined();
  });

  it("refuses an address after too many failures without looking its key up", async () => {
    expect(await statusOf("a", "bad")).toBe(401);
    expect(await statusOf("a")).toBe(401);
    expect(await statusOf("a", "good")).toBe(429);
    expect(lookups).toBe(1);
    expect(await statusOf("b", "good")).toBeUndefined();
  });

  it("lets the address in again when its window ends, and says when that is", async () => {
    await statusOf("a", "bad");
    now += 4000;
    await statusOf("a", "bad");
    const { answer, response } = recorder();
    await gate.authenticate(requestFrom("a", "good"), response);
    expect(answer.headers?.["retry-after"]).toBe("6");
    now += 6000;
    expect(await statusOf("a", "good")).toBeUndefined();
  });

  it("counts credentials another check refused towards the same limit", async () => {
    const statuses = [1, 2, 3].map(() => {
      const { answer, response } = recorder();
      gate.refuse(requestFrom("a"), response);
      return answer.status;
    });
    expect(statuses).toEqual([401, 401, 429]);
    expect(await statusOf("a", "good")).toBe(429);
  });
});
