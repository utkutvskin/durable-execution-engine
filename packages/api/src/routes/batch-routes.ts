import { z } from "zod";
import type { BatchOperation } from "@dee/core/internal";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type RawRequest, type Route } from "./route.ts";

const batchResetPointSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("step"), step: z.number().int().min(1) }),
    z.object({ kind: z.literal("failed-step") }),
  ])
  .meta({ id: "BatchResetPoint" });

const batchRequestSchema = z
  .object({
    operation: z.enum(["cancel", "terminate", "signal", "reset", "requeue"]),
    query: z.string().max(2000),
    reason: z.string().max(1000).optional(),
    signal: z
      .object({ name: z.string().min(1).max(255), payload: z.unknown().optional() })
      .optional(),
    resetPoint: batchResetPointSchema.optional(),
    runsPerSecond: z.number().positive().max(100_000).optional(),
    pageSize: z.number().int().min(1).max(1000).optional(),
  })
  .meta({ id: "BatchRequest" });

const batchSchema = z
  .object({
    batchId: z.string(),
    operation: z.string(),
    query: z.string(),
    reason: z.string().nullable(),
    runId: z.string(),
    status: z.string(),
    total: z.number().int(),
    applied: z.number().int(),
    skipped: z.number().int(),
    remaining: z.number().int(),
    pageSize: z.number().int(),
    pageIntervalMs: z.number().int(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "Batch" });

const batchListSchema = z.object({ batches: z.array(batchSchema) }).meta({ id: "BatchList" });

const batchTargetListSchema = z
  .object({
    targets: z.array(
      z.object({
        position: z.number().int(),
        runId: z.string(),
        state: z.enum(["PENDING", "APPLIED", "SKIPPED"]),
        detail: z.string().nullable(),
        appliedAt: z.iso.datetime().nullable(),
      }),
    ),
  })
  .meta({ id: "BatchTargetList" });

const batchListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const batchTargetQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

function toBatchBody(batch: BatchOperation): z.input<typeof batchSchema> {
  return {
    batchId: batch.batchId,
    operation: batch.operation,
    query: batch.query,
    reason: batch.reason,
    runId: batch.runId,
    status: batch.status,
    total: batch.total,
    applied: batch.applied,
    skipped: batch.skipped,
    remaining: batch.remaining,
    pageSize: batch.pageSize,
    pageIntervalMs: batch.pageIntervalMs,
    createdAt: batch.createdAt.toISOString(),
  };
}

function batchIdOf(request: RawRequest): string {
  return request.params["batchId"] ?? "";
}

/**
 * The batch operation endpoints.
 */
export function createBatchRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/batches",
      operationId: "startBatch",
      audit: {
        action: "batch.start",
        describe: (_request, result) => ({
          details: { batchId: (result.body as { batchId?: unknown }).batchId ?? null },
        }),
      },
      summary:
        "Cancel, terminate, signal, reset or requeue every run a visibility query matches, as a durable, rate limited batch.",
      body: batchRequestSchema,
      responses: {
        201: { description: "The batch was started.", schema: batchSchema },
        ...commonErrors,
      },
      async handle(request) {
        const batch = await service.startBatch(request.namespaceId, request.parsedBody);
        return { status: 201, body: toBatchBody(batch) };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/batches",
      operationId: "listBatches",
      summary: "List the namespace's batch operations, newest first.",
      query: batchListQuerySchema,
      responses: {
        200: { description: "The batches.", schema: batchListSchema },
        ...commonErrors,
      },
      async handle(request) {
        const batches = await service.listBatches(request.namespaceId, request.parsedQuery.limit);
        return { status: 200, body: { batches: batches.map(toBatchBody) } };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/batches/{batchId}",
      operationId: "getBatch",
      summary: "Read a batch operation and its progress.",
      responses: {
        200: { description: "The batch.", schema: batchSchema },
        ...commonErrors,
        404: errorResponse("The batch does not exist in the caller's namespace."),
      },
      async handle(request) {
        const batch = await service.getBatch(request.namespaceId, batchIdOf(request));
        return { status: 200, body: toBatchBody(batch) };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/batches/{batchId}/targets",
      operationId: "listBatchTargets",
      summary: "List the runs a batch targets and what it did to each, in position order.",
      query: batchTargetQuerySchema,
      responses: {
        200: { description: "The targets.", schema: batchTargetListSchema },
        ...commonErrors,
        404: errorResponse("The batch does not exist in the caller's namespace."),
      },
      async handle(request) {
        const targets = await service.listBatchTargets(request.namespaceId, batchIdOf(request), {
          ...(request.parsedQuery.after === undefined
            ? {}
            : { afterPosition: request.parsedQuery.after }),
          ...(request.parsedQuery.limit === undefined ? {} : { limit: request.parsedQuery.limit }),
        });
        return {
          status: 200,
          body: {
            targets: targets.map((target) => ({
              ...target,
              appliedAt: target.appliedAt === null ? null : target.appliedAt.toISOString(),
            })),
          },
        };
      },
    }),
  ];
}
