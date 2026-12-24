import { clearTimeout, setTimeout } from "node:timers";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import type { AuthenticatedNamespace } from "../api-keys.ts";
import type { QuotaGuard } from "../quota-guard.ts";
import type { RunService } from "../run-service.ts";
import { send, sendRejection } from "./http.ts";

const DEFAULT_STREAM_POLL_MS = 500;
const STREAM_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_STREAMS_PER_NAMESPACE = 20;
const DEFAULT_MAX_STREAM_LIFETIME_MS = 15 * 60_000;
const STREAM_RETRY_AFTER_SECONDS = 5;

function sleepUnlessClosed(response: ServerResponse, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      response.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    response.once("close", finish);
  });
}

function isClosed(response: ServerResponse): boolean {
  return response.destroyed || response.writableEnded;
}

function parseStreamCursor(url: URL, request: IncomingMessage): number {
  const raw = url.searchParams.get("after") ?? request.headers["last-event-id"] ?? "0";
  const value = Array.isArray(raw) ? (raw[0] ?? "0") : raw;
  if (!/^\d{1,15}$/.test(value)) {
    throw new z.ZodError([
      { code: "custom", path: ["after"], message: "must be a non negative integer" },
    ]);
  }
  return Number(value);
}

/**
 * Options for `createRunStreams`, as `ApiOptions` describes them.
 */
export interface RunStreamOptions {
  readonly nowMs: () => number;
  readonly streamPollMs?: number | undefined;
  readonly maxStreamsPerNamespace?: number | undefined;
  readonly maxStreamLifetimeMs?: number | undefined;
}

/**
 * Serves the history of one run as server sent events.
 */
export type StreamRun = (
  request: IncomingMessage,
  response: ServerResponse,
  identity: AuthenticatedNamespace,
  runId: string,
  url: URL,
) => Promise<void>;

/**
 * Creates the handler of `GET /v1/runs/{runId}/stream`. It counts the open
 * streams of each namespace and refuses one over the limit.
 */
export function createRunStreams(
  service: Pick<RunService, "readHistorySince">,
  quotaGuard: QuotaGuard,
  options: RunStreamOptions,
): StreamRun {
  const { nowMs } = options;
  const streamPollMs = options.streamPollMs ?? DEFAULT_STREAM_POLL_MS;
  const maxStreams = options.maxStreamsPerNamespace ?? DEFAULT_MAX_STREAMS_PER_NAMESPACE;
  const maxStreamLifetimeMs = options.maxStreamLifetimeMs ?? DEFAULT_MAX_STREAM_LIFETIME_MS;
  const openStreams = new Map<string, number>();

  async function streamRun(
    request: IncomingMessage,
    response: ServerResponse,
    identity: AuthenticatedNamespace,
    runId: string,
    url: URL,
  ): Promise<void> {
    const rejection = await quotaGuard.check(identity.namespaceId, "read");
    if (rejection !== undefined) {
      sendRejection(response, rejection);
      return;
    }
    const open = openStreams.get(identity.namespaceId) ?? 0;
    if (open >= maxStreams) {
      send(
        response,
        429,
        {
          error: {
            code: "stream_limit_reached",
            message: `the namespace already has ${String(open)} streams open`,
          },
        },
        { "retry-after": String(STREAM_RETRY_AFTER_SECONDS) },
      );
      return;
    }
    openStreams.set(identity.namespaceId, open + 1);
    try {
      await pumpStream(request, response, identity, runId, url);
    } finally {
      const remaining = (openStreams.get(identity.namespaceId) ?? 1) - 1;
      if (remaining <= 0) {
        openStreams.delete(identity.namespaceId);
      } else {
        openStreams.set(identity.namespaceId, remaining);
      }
    }
  }

  async function pumpStream(
    request: IncomingMessage,
    response: ServerResponse,
    identity: AuthenticatedNamespace,
    runId: string,
    url: URL,
  ): Promise<void> {
    let cursor = parseStreamCursor(url, request);
    let slice = await service.readHistorySince(identity.namespaceId, runId, cursor);
    const deadline = nowMs() + maxStreamLifetimeMs;
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    });
    response.write(": open\n\n");
    let lastStatus: string | undefined;
    let idlePolls = 0;
    const heartbeatEvery = Math.max(1, Math.round(STREAM_HEARTBEAT_MS / streamPollMs));
    while (!isClosed(response)) {
      const last = slice.events.at(-1);
      if (slice.events.length > 0 || slice.status !== lastStatus) {
        if (last !== undefined) {
          cursor = last.sequenceNumber;
        }
        lastStatus = slice.status;
        idlePolls = 0;
        response.write(
          `id: ${String(cursor)}\nevent: slice\ndata: ${JSON.stringify({
            events: slice.events,
            status: slice.status,
            closed: slice.closed,
          })}\n\n`,
        );
      } else if (slice.closed) {
        response.write("event: end\ndata: {}\n\n");
        response.end();
        return;
      } else {
        idlePolls += 1;
        if (idlePolls % heartbeatEvery === 0) {
          response.write(": ping\n\n");
        }
      }
      const remainingMs = deadline - nowMs();
      if (remainingMs <= 0) {
        response.write("event: reconnect\ndata: {}\n\n");
        response.end();
        return;
      }
      await sleepUnlessClosed(response, Math.min(streamPollMs, remainingMs));
      if (isClosed(response)) {
        return;
      }
      slice = await service.readHistorySince(identity.namespaceId, runId, cursor);
    }
  }

  return streamRun;
}
