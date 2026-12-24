import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EngineMetrics, HealthChecks, Logger } from "@dee/core";
import { METRICS_CONTENT_TYPE } from "@dee/core/internal";
import { bearerToken, send, sendError } from "./http.ts";
import type { AuthGate } from "./auth-gate.ts";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * What the operational endpoints read from.
 */
export interface OperationalOptions {
  readonly health: HealthChecks;
  readonly metrics: EngineMetrics;
  readonly logger: Logger;
  readonly authGate: AuthGate;
  readonly nowMs: () => number;
  readonly metricsToken?: string | undefined;
  readonly metricsCacheMs?: number | undefined;
}

/**
 * Answers a request for an operational endpoint; false when `pathname` is none.
 */
export type HandleOperational = (
  pathname: string,
  request: IncomingMessage,
  response: ServerResponse,
) => Promise<boolean>;

/**
 * Creates the handler of `GET /health`, `GET /ready` and `GET /metrics`. The
 * metrics are rendered once for concurrent requests and kept for
 * `metricsCacheMs`.
 */
export function createOperationalEndpoints(options: OperationalOptions): HandleOperational {
  const { health, metrics, logger, authGate, nowMs } = options;
  const metricsCacheMs = options.metricsCacheMs ?? 0;
  let cachedMetrics: { text: string; expiresAt: number } | undefined;
  let pendingMetrics: Promise<string> | undefined;

  function metricsTokenAccepted(request: IncomingMessage): boolean {
    if (options.metricsToken === undefined) {
      return true;
    }
    const presented = bearerToken(request);
    return (
      presented !== undefined && timingSafeEqual(digest(presented), digest(options.metricsToken))
    );
  }

  function renderMetrics(): Promise<string> {
    if (cachedMetrics !== undefined && nowMs() < cachedMetrics.expiresAt) {
      return Promise.resolve(cachedMetrics.text);
    }
    pendingMetrics ??= (async (): Promise<string> => {
      try {
        const text = await metrics.render();
        if (metricsCacheMs > 0) {
          cachedMetrics = { text, expiresAt: nowMs() + metricsCacheMs };
        }
        return text;
      } finally {
        pendingMetrics = undefined;
      }
    })();
    return pendingMetrics;
  }

  async function handleOperational(
    pathname: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<boolean> {
    if (pathname === "/health") {
      send(response, 200, health.live());
      return true;
    }
    if (pathname === "/ready") {
      const readiness = await health.ready();
      send(response, readiness.ready ? 200 : 503, {
        status: readiness.ready ? "ok" : "unavailable",
        checks: readiness.checks,
      });
      return true;
    }
    if (pathname === "/metrics") {
      if (!metricsTokenAccepted(request)) {
        authGate.refuse(request, response);
        return true;
      }
      let text: string;
      try {
        text = await renderMetrics();
      } catch (error) {
        logger.error("metrics render failed", { error });
        sendError(response, 503, "metrics_unavailable", "metrics could not be collected");
        return true;
      }
      response.writeHead(200, {
        "content-type": METRICS_CONTENT_TYPE,
        "content-length": Buffer.byteLength(text),
        "x-content-type-options": "nosniff",
      });
      response.end(text);
      return true;
    }
    return false;
  }

  return handleOperational;
}
