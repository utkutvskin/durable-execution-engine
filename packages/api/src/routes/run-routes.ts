import { z } from "zod";
import { PRIORITY_RANGE } from "@dee/core";
import { MAX_START_KEY_LENGTH } from "@dee/core/internal";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type Route } from "./route.ts";
import { notFound, pageQuerySchema, pauseSchema, runIdOf } from "./shared.ts";

const runStatusSchema = z.enum([
  "RUNNING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
  "TERMINATED",
  "TIMED_OUT",
  "CONTINUED_AS_NEW",
]);

const searchAttributeValueSchema = z.union([z.string(), z.number(), z.boolean()]);

const runSummarySchema = z
  .object({
    runId: z.uuid(),
    workflowType: z.string(),
    status: runStatusSchema,
    startedAt: z.iso.datetime(),
    closedAt: z.iso.datetime().nullable(),
    searchAttributes: z.record(z.string(), searchAttributeValueSchema).meta({
      description: "The run's search attributes, as visibility queries see them.",
    }),
    memo: z.unknown().meta({ description: "The memo the run was started with, or null." }),
  })
  .meta({ id: "RunSummary" });

const runDescriptionSchema = runSummarySchema
  .extend({
    input: z.unknown(),
    result: z.unknown(),
    error: z.object({ name: z.string(), message: z.string() }).nullable(),
    lastSequenceNumber: z.number().int(),
    idempotencyKey: z.string().nullable(),
    concurrency: z
      .object({
        key: z.string(),
        limit: z.number().int(),
        holders: z.number().int(),
        holdsSlot: z.boolean(),
        waitingForSlot: z.boolean(),
      })
      .optional()
      .meta({
        description:
          "Present when the run's workflow has a concurrency key: the key, its limit, how many runs hold a slot, whether this run holds one and whether it waits for one.",
      }),
    paused: z.array(pauseSchema).optional().meta({
      description:
        "Present when a pause holds back the run's tasks: its own pause, its queue's and its namespace's, run first.",
    }),
    continuedAsRunId: z.uuid().optional().meta({
      description: "Present when the run continued as new: the next run of its chain.",
    }),
  })
  .meta({ id: "RunDescription" });

const startRequestSchema = z
  .object({
    workflowType: z.string().min(1).max(255),
    input: z.unknown().optional(),
    runTimeoutMs: z.number().positive().optional(),
    executionTimeoutMs: z.number().positive().optional(),
    searchAttributes: z.record(z.string(), searchAttributeValueSchema).optional().meta({
      description: "Typed values the run can be found by: strings, numbers and booleans.",
    }),
    memo: z.unknown().optional().meta({
      description: "A JSON value shown with the run and never indexed.",
    }),
    priority: z.number().int().min(PRIORITY_RANGE.min).max(PRIORITY_RANGE.max).optional().meta({
      description: "Orders the run's tasks, higher first (default 0). Its child runs inherit it.",
    }),
    idempotencyTtlMs: z.number().int().positive().optional().meta({
      description:
        "How long the Idempotency-Key keeps mapping to the run it started. A start after it creates a new run.",
    }),
    debounce: z
      .object({
        key: z.string().min(1).max(MAX_START_KEY_LENGTH),
        windowMs: z.number().int().positive(),
      })
      .optional()
      .meta({
        description:
          "Folds every start of the key within windowMs of the first into one run, started with the last input when the window closes. Answers 202.",
      }),
    singleton: z
      .object({
        key: z.string().min(1).max(MAX_START_KEY_LENGTH),
        whenOpen: z.enum(["refuse", "queue"]).optional(),
      })
      .optional()
      .meta({
        description:
          "Allows one open run per key. While one is open a start is refused with 409 singleton_open (the default) or queued and answered 202.",
      }),
  })
  .meta({ id: "StartRunRequest" });

const pendingStartSchema = z
  .object({
    runId: z.uuid(),
    kind: z.enum(["debounce", "singleton"]),
    key: z.string(),
    workflowType: z.string(),
    fireAt: z.iso.datetime().nullable(),
    startCount: z.number().int(),
  })
  .meta({ id: "PendingStart" });

const pendingStartResponseSchema = z
  .object({ created: z.literal(false), pending: pendingStartSchema })
  .meta({ id: "PendingStartResponse" });

const startResponseSchema = z
  .object({ created: z.boolean(), run: runDescriptionSchema })
  .meta({ id: "StartRunResponse" });

const listQuerySchema = z.object({
  status: runStatusSchema.optional(),
  workflowType: z.string().min(1).optional(),
  startedAfter: z.iso.datetime().optional(),
  startedBefore: z.iso.datetime().optional(),
  query: z.string().optional().meta({
    description:
      "A visibility query, for example status = 'FAILED' and customerId = 'c-1'. A query that does not parse answers 400 invalid_query with its position.",
  }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).optional(),
});

const listResponseSchema = z
  .object({ runs: z.array(runSummarySchema), nextCursor: z.string().optional() })
  .meta({ id: "RunListResponse" });

const historyResponseSchema = z
  .object({
    nextCursor: z.string().optional(),
    events: z.array(
      z.object({
        sequenceNumber: z.number().int(),
        createdAt: z.iso.datetime(),
        version: z.number().int().min(1),
        event: z.looseObject({ type: z.string() }),
      }),
    ),
  })
  .meta({ id: "HistoryResponse" });

const namespaceSchema = z
  .object({ id: z.uuid(), name: z.string() })
  .meta({ id: "NamespaceDescription" });

const reasonRequestSchema = z
  .object({ reason: z.string().max(1000).optional() })
  .meta({ id: "ReasonRequest" });

const sequenceResponseSchema = z
  .object({ sequenceNumber: z.number().int() })
  .meta({ id: "SequenceResponse" });

const cancelResponseSchema = z
  .object({ requested: z.boolean(), sequenceNumber: z.number().int() })
  .meta({ id: "CancelResponse" });

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

/**
 * The endpoints that start, list, describe, cancel and terminate runs, and the namespace they live in.
 */
export function createRunRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/runs",
      operationId: "startRun",
      summary: "Start a workflow run. Repeating an Idempotency-Key returns the same run.",
      body: startRequestSchema,
      headerParameters: [
        {
          name: "Idempotency-Key",
          description: "Optional. Two starts with the same key in one namespace create one run.",
        },
      ],
      responses: {
        200: {
          description: "The idempotency key had started this run already.",
          schema: startResponseSchema,
        },
        201: { description: "The run was created.", schema: startResponseSchema },
        202: {
          description:
            "The start was recorded and creates its run later: a debounced or queued singleton start.",
          schema: pendingStartResponseSchema,
        },
        ...commonErrors,
        409: errorResponse(
          "The idempotency key was used for a different request, or a singleton run of the key is open.",
        ),
      },
      async handle(request) {
        const key = request.headers["idempotency-key"];
        if (key !== undefined && (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
          throw new z.ZodError([
            {
              code: "custom",
              path: ["Idempotency-Key"],
              message: `must be 1 to ${String(MAX_IDEMPOTENCY_KEY_LENGTH)} characters`,
            },
          ]);
        }
        const result = await service.requestStart(request.namespaceId, {
          workflowType: request.parsedBody.workflowType,
          input: request.parsedBody.input,
          ...(request.parsedBody.runTimeoutMs === undefined
            ? {}
            : { runTimeoutMs: request.parsedBody.runTimeoutMs }),
          ...(request.parsedBody.executionTimeoutMs === undefined
            ? {}
            : { executionTimeoutMs: request.parsedBody.executionTimeoutMs }),
          ...(request.parsedBody.searchAttributes === undefined
            ? {}
            : { searchAttributes: request.parsedBody.searchAttributes }),
          ...(request.parsedBody.memo === undefined ? {} : { memo: request.parsedBody.memo }),
          ...(request.parsedBody.priority === undefined
            ? {}
            : { priority: request.parsedBody.priority }),
          ...(request.parsedBody.idempotencyTtlMs === undefined
            ? {}
            : { idempotencyTtlMs: request.parsedBody.idempotencyTtlMs }),
          ...(request.parsedBody.debounce === undefined
            ? {}
            : { debounce: request.parsedBody.debounce }),
          ...(request.parsedBody.singleton === undefined
            ? {}
            : {
                singleton: {
                  key: request.parsedBody.singleton.key,
                  ...(request.parsedBody.singleton.whenOpen === undefined
                    ? {}
                    : { whenOpen: request.parsedBody.singleton.whenOpen }),
                },
              }),
          ...(key === undefined ? {} : { idempotencyKey: key }),
          ...(request.headers["traceparent"] === undefined
            ? {}
            : { traceparent: request.headers["traceparent"] }),
        });
        if ("pending" in result) {
          return { status: 202, body: result };
        }
        return { status: result.created ? 201 : 200, body: result };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/runs",
      operationId: "listRuns",
      summary: "List the namespace's runs, newest first.",
      query: listQuerySchema,
      responses: {
        200: { description: "One page of runs.", schema: listResponseSchema },
        ...commonErrors,
      },
      async handle(request) {
        const page = await service.listRuns(request.namespaceId, request.parsedQuery);
        return { status: 200, body: page };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/namespace",
      operationId: "describeNamespace",
      summary: "Describe the namespace the api key belongs to.",
      responses: {
        200: { description: "The namespace.", schema: namespaceSchema },
        ...commonErrors,
      },
      async handle(request) {
        return { status: 200, body: await service.describeNamespace(request.namespaceId) };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/runs/{runId}",
      operationId: "describeRun",
      summary: "Describe one run.",
      responses: {
        200: { description: "The run.", schema: runDescriptionSchema },
        ...commonErrors,
        404: notFound,
      },
      async handle(request) {
        return {
          status: 200,
          body: await service.describeRun(request.namespaceId, runIdOf(request)),
        };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/runs/{runId}/history",
      operationId: "getHistory",
      summary: "Read one page of the run's event history. Follow nextCursor for the rest.",
      query: pageQuerySchema,
      responses: {
        200: { description: "The events in sequence order.", schema: historyResponseSchema },
        ...commonErrors,
        404: notFound,
      },
      async handle(request) {
        const page = await service.getHistory(
          request.namespaceId,
          runIdOf(request),
          request.parsedQuery,
        );
        return { status: 200, body: page };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/cancel",
      operationId: "cancelRun",
      audit: { action: "run.cancel" },
      summary: "Request graceful cancellation of an open run.",
      body: reasonRequestSchema,
      responses: {
        202: { description: "The cancellation was requested.", schema: cancelResponseSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The run is closed."),
      },
      async handle(request) {
        const receipt = await service.cancelRun(
          request.namespaceId,
          runIdOf(request),
          request.parsedBody.reason,
        );
        return { status: 202, body: receipt };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/terminate",
      operationId: "terminateRun",
      audit: { action: "run.terminate" },
      summary: "Close an open run immediately, without compensation.",
      body: reasonRequestSchema,
      responses: {
        200: { description: "The run was terminated.", schema: sequenceResponseSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The run is closed."),
      },
      async handle(request) {
        const receipt = await service.terminateRun(
          request.namespaceId,
          runIdOf(request),
          request.parsedBody.reason,
        );
        return { status: 200, body: receipt };
      },
    }),
  ];
}
