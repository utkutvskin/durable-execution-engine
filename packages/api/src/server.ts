import { performance } from "node:perf_hooks";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  type PayloadCodec,
  type Pool,
  createEngineMetrics,
  createHealthChecks,
  createLogger,
  type EngineMetrics,
  type HealthChecks,
  type Logger,
  type Tracing,
  type WorkflowRegistry,
} from "@dee/core";
import {
  createApiKeyStore,
  scopeAllows,
  type ApiKeyStore,
  type AuthenticatedNamespace,
} from "./api-keys.ts";
import { createAdminService, type AdminService } from "./admin.ts";
import { createAdminRoutes } from "./admin-routes.ts";
import { createAuditLog, type AuditLog } from "./audit-log.ts";
import { buildOpenApiDocument, type JsonObject } from "./openapi.ts";
import { resolveCorrelationId, withCorrelationId } from "@dee/core/internal";
import { createQuotaGuard, type QuotaGuard, type RequestKind } from "./quota-guard.ts";
import { createRoutes } from "./routes.ts";
import type { RawRequest, Route, RouteResult } from "./routes/route.ts";
import { createRunService, type RunService } from "./run-service.ts";
import {
  MalformedRequestError,
  readBody,
  matchPath,
  send,
  sendError,
  sendRejection,
  classifyFailure,
} from "./server/http.ts";
import { createAuthGate } from "./server/auth-gate.ts";
import { createRunStreams } from "./server/run-streams.ts";
import { createOperationalEndpoints } from "./server/operational-endpoints.ts";

/**
 * Serves requests the api does not own, such as the web ui's static files.
 * Returns true when it answered the request.
 */
export type SideHandler = (request: IncomingMessage, response: ServerResponse) => boolean;

/**
 * Options for `createApiHandler`. `queueName` is the queue the workflow
 * tasks of started, signalled and cancelled runs go to. With `tracing`, a
 * started run gets a `workflow.start` span that continues the request's
 * `traceparent` header and that the run's later spans hang under.
 *
 * `GET /health`, `GET /ready` and `GET /metrics` are public. `health` and
 * `metrics` default to the ones built over the pool. Every request gets a
 * correlation id (the `x-correlation-id` request header when usable, else a
 * new uuid), returned in the same response header and attached to the
 * request's log lines written through `logger`.
 *
 * `GET /v1/runs/{runId}/stream` is a server sent events stream of a run's
 * history, polled from the database every `streamPollMs` (default 500). It
 * is not part of the OpenAPI document. The handler reads its clocks and
 * timers from `node:perf_hooks` and `node:timers`, which workflow decisions
 * do not patch, so it keeps working in a process that also decides workflows. `sideHandler` is offered every request
 * first and answers the ones that are not api calls.
 *
 * Limits: a namespace can hold `maxStreamsPerNamespace` streams open (default
 * 20, more answer 429), and a stream ends after `maxStreamLifetimeMs`
 * (default 15 minutes) so the client reconnects with `Last-Event-ID`. A
 * client address that presents `authThrottle.maxFailures` (default 20)
 * missing or wrong credentials within `authThrottle.windowMs` (default 60
 * seconds) is answered 429 without any database query until the window
 * ends. The address is the socket's; behind a proxy it is the proxy's.
 *
 * `metricsToken` makes `/metrics` require that bearer token. `metricsCacheMs`
 * (default 0, off) serves one rendered scrape for that long, so scrapes cost
 * one set of aggregate queries per interval. With `workflows`, starting a run
 * of a type the registry does not know answers 400. `nowMs` replaces the
 * monotonic clock of the throttle, the metrics cache and the stream lifetime.
 *
 * Every key has a scope (see `ApiKeyScope`): a route needs `read` for a
 * get, `operate` for a post and `admin` under `/v1/admin`, and a weaker key
 * is answered 403 before its body is read. An expired key is answered 401
 * like an unknown one. Each successful admin or operator action (a route
 * with `audit`) is appended to `auditLog` with the calling key as its actor;
 * the entry is written after the action, so a failed write is logged and
 * the action stands.
 *
 * `readPool` is a pool on a read replica: run lists, run descriptions,
 * histories (the ui's reads among them) and the metrics scrape read from it,
 * with read-your-writes for `readYourWritesMs` after a start or signal (see
 * `RunServiceOptions.readPool`). Everything else uses `pool`.
 *
 * `payloadCodec` encodes the payloads the api stores (see
 * `RunServiceOptions.payloadCodec`); reads return them as stored, and
 * `POST /v1/codec/decode` decodes them for the UI and CLI, masking the keys
 * in `maskFields`.
 */
export interface ApiOptions {
  /** Encodes the payloads the api stores and decodes them for the codec endpoint. */
  readonly payloadCodec?: PayloadCodec;
  /** Object keys the codec endpoint answers as `"[masked]"`. */
  readonly maskFields?: readonly string[];
  readonly queueName: string;
  readonly maxBodyBytes?: number;
  readonly apiKeys?: ApiKeyStore;
  readonly maxQueueDepth?: number;
  readonly tracing?: Tracing;
  readonly health?: HealthChecks;
  readonly metrics?: EngineMetrics;
  readonly logger?: Logger;
  readonly streamPollMs?: number;
  readonly sideHandler?: SideHandler;
  readonly workflows?: WorkflowRegistry;
  readonly maxStreamsPerNamespace?: number;
  readonly maxStreamLifetimeMs?: number;
  readonly authThrottle?: { readonly maxFailures?: number; readonly windowMs?: number };
  readonly metricsToken?: string;
  readonly metricsCacheMs?: number;
  readonly nowMs?: () => number;
  readonly readPool?: Pool;
  readonly readYourWritesMs?: number;
}

/**
 * Replacements for the services `createApiHandler` builds over its pool:
 * the run service, the quota guard, the audit log and the service behind
 * the admin routes. A service that is left out is built from `ApiOptions`.
 */
export interface ApiParts {
  readonly service?: RunService;
  readonly quotaGuard?: QuotaGuard;
  readonly auditLog?: AuditLog;
  readonly admin?: AdminService;
}

/**
 * What `createApiServer` returns: the http `server`, which the caller
 * listens on, the `listener` to mount in a server of your own instead, the
 * api key store, the OpenAPI document and the metrics behind `/metrics`.
 */
export interface ApiServer {
  readonly server: Server;
  readonly listener: (request: IncomingMessage, response: ServerResponse) => void;
  readonly apiKeys: ApiKeyStore;
  readonly openApiDocument: JsonObject;
  readonly metrics: EngineMetrics;
}

/**
 * The request handler plus the pieces it was built from.
 */
export interface ApiHandler {
  readonly listener: (request: IncomingMessage, response: ServerResponse) => void;
  readonly apiKeys: ApiKeyStore;
  readonly auditLog: AuditLog;
  readonly routes: readonly Route[];
  readonly openApiDocument: JsonObject;
  readonly metrics: EngineMetrics;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const STREAM_PATH = "/v1/runs/{runId}/stream";
async function writeAuditEntry(
  auditLog: AuditLog,
  logger: Logger,
  route: Route,
  identity: AuthenticatedNamespace,
  request: RawRequest,
  result: RouteResult,
): Promise<void> {
  const spec = route.audit;
  if (spec === undefined) {
    return;
  }
  try {
    const described = spec.describe?.(request, result) ?? {};
    const firstParam = Object.values(request.params)[0];
    const body = request.body;
    await auditLog.record({
      actor: identity,
      action: spec.action,
      namespace: described.namespace === undefined ? identity.namespace : described.namespace,
      target: described.target === undefined ? (firstParam ?? null) : described.target,
      details:
        described.details ??
        (typeof body === "object" && body !== null && !Array.isArray(body)
          ? (body as Record<string, unknown>)
          : {}),
    });
  } catch (error) {
    logger.error("audit log write failed", { action: spec.action, error });
  }
}

/**
 * Builds the request handler for the api over `pool`. Public endpoints:
 * `GET /openapi.json`. Everything under `/v1` needs a bearer api key and is
 * scoped to that key's namespace.
 */
export function createApiHandler(
  pool: Pool,
  options: ApiOptions,
  parts: ApiParts = {},
): ApiHandler {
  const apiKeys = options.apiKeys ?? createApiKeyStore(pool);
  const service =
    parts.service ??
    createRunService(pool, {
      queueName: options.queueName,
      ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
      ...(options.workflows === undefined ? {} : { workflows: options.workflows }),
      ...(options.readPool === undefined ? {} : { readPool: options.readPool }),
      ...(options.readYourWritesMs === undefined
        ? {}
        : { readYourWritesMs: options.readYourWritesMs }),
      ...(options.payloadCodec === undefined ? {} : { payloadCodec: options.payloadCodec }),
      ...(options.maskFields === undefined ? {} : { maskFields: options.maskFields }),
    });
  const auditLog = parts.auditLog ?? createAuditLog(pool);
  const admin = parts.admin ?? createAdminService(pool, apiKeys, auditLog);
  const routes = [...createRoutes(service), ...createAdminRoutes(admin)];
  const openApiDocument = buildOpenApiDocument(routes);
  const quotaGuard =
    parts.quotaGuard ??
    createQuotaGuard(pool, {
      queueName: options.queueName,
      ...(options.maxQueueDepth === undefined ? {} : { maxQueueDepth: options.maxQueueDepth }),
    });
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const metrics =
    options.metrics ??
    createEngineMetrics(options.readPool ?? pool, { queues: [options.queueName] });
  const logger = options.logger ?? createLogger();
  const nowMs = options.nowMs ?? ((): number => performance.now());
  const authGate = createAuthGate(apiKeys, {
    nowMs,
    maxFailures: options.authThrottle?.maxFailures,
    windowMs: options.authThrottle?.windowMs,
  });
  const handleOperational = createOperationalEndpoints({
    health: options.health ?? createHealthChecks(pool),
    metrics,
    logger,
    authGate,
    nowMs,
    metricsToken: options.metricsToken,
    metricsCacheMs: options.metricsCacheMs,
  });
  const streamRun = createRunStreams(service, quotaGuard, {
    nowMs,
    streamPollMs: options.streamPollMs,
    maxStreamsPerNamespace: options.maxStreamsPerNamespace,
    maxStreamLifetimeMs: options.maxStreamLifetimeMs,
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      throw new MalformedRequestError("the request url is malformed");
    }
    const method = (request.method ?? "GET").toLowerCase();

    if (options.sideHandler?.(request, response) === true) {
      return;
    }

    if (method === "get" && (await handleOperational(url.pathname, request, response))) {
      return;
    }

    if (url.pathname === "/openapi.json" && method === "get") {
      send(response, 200, openApiDocument);
      return;
    }

    const streamParams = method === "get" ? matchPath(STREAM_PATH, url.pathname) : undefined;
    if (streamParams !== undefined) {
      const streamIdentity = await authGate.authenticate(request, response);
      if (streamIdentity === undefined) {
        return;
      }
      await streamRun(request, response, streamIdentity, streamParams["runId"] ?? "", url);
      return;
    }

    const candidates = routes
      .map((route) => ({ route, params: matchPath(route.path, url.pathname) }))
      .filter((candidate) => candidate.params !== undefined);
    if (candidates.length === 0) {
      sendError(response, 404, "not_found", "no such endpoint");
      return;
    }

    const identity = await authGate.authenticate(request, response);
    if (identity === undefined) {
      return;
    }

    const match = candidates.find((candidate) => candidate.route.method === method);
    if (match?.params === undefined) {
      send(
        response,
        405,
        { error: { code: "method_not_allowed", message: "method not allowed" } },
        { allow: candidates.map((candidate) => candidate.route.method.toUpperCase()).join(", ") },
      );
      return;
    }

    if (!scopeAllows(identity.scope, match.route.scope)) {
      sendError(
        response,
        403,
        "forbidden",
        `this api key has the ${identity.scope} scope and ${match.route.operationId} needs ${match.route.scope}`,
      );
      return;
    }

    const kind: RequestKind =
      method === "get" || match.route.scope === "admin"
        ? "read"
        : match.route.operationId === "startRun"
          ? "start"
          : "write";
    const rejection = await quotaGuard.check(identity.namespaceId, kind);
    if (rejection !== undefined) {
      sendRejection(response, rejection);
      return;
    }

    const rawRequest: RawRequest = {
      namespaceId: identity.namespaceId,
      params: match.params,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [
          name,
          Array.isArray(value) ? value[0] : value,
        ]),
      ),
      body: method === "post" ? await readBody(request, maxBodyBytes) : undefined,
    };
    const result = await match.route.execute(rawRequest);
    if (match.route.audit !== undefined && result.status < 400) {
      await writeAuditEntry(auditLog, logger, match.route, identity, rawRequest, result);
    }
    send(response, result.status, result.body);
  }

  return {
    apiKeys,
    auditLog,
    routes,
    openApiDocument,
    metrics,
    listener(request, response): void {
      const correlationId = resolveCorrelationId(
        Array.isArray(request.headers["x-correlation-id"])
          ? request.headers["x-correlation-id"][0]
          : request.headers["x-correlation-id"],
      );
      response.setHeader("x-correlation-id", correlationId);
      const startedAt = performance.now();
      response.on("finish", () => {
        withCorrelationId(correlationId, () => {
          logger.info("request completed", {
            method: request.method,
            path: (request.url ?? "/").split("?")[0],
            status: response.statusCode,
            durationMs: Math.round(performance.now() - startedAt),
          });
        });
      });
      withCorrelationId(correlationId, () => handle(request, response)).catch((error: unknown) => {
        const mapped = classifyFailure(error);
        if (mapped.status === 500 || response.headersSent) {
          withCorrelationId(correlationId, () => {
            logger.error("request failed", {
              method: request.method,
              path: (request.url ?? "/").split("?")[0],
              error,
            });
          });
        }
        if (response.headersSent) {
          response.destroy();
          return;
        }
        send(response, mapped.status, mapped.body);
      });
    },
  };
}

/**
 * Creates the api over `pool` with an http server around it. The caller
 * listens.
 */
export function createApiServer(pool: Pool, options: ApiOptions): ApiServer {
  return createApiServerFromParts(pool, options);
}

/**
 * `createApiServer` with some of its services replaced by `parts`. Its result
 * also has the routes and the audit log.
 */
export function createApiServerFromParts(
  pool: Pool,
  options: ApiOptions,
  parts: ApiParts = {},
): { server: Server } & ApiHandler {
  const handler = createApiHandler(pool, options, parts);
  return { ...handler, server: createServer(handler.listener) };
}
