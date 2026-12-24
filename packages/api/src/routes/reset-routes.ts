import { z } from "zod";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type Route } from "./route.ts";
import { notFound, runIdOf } from "./shared.ts";

const resetPointSchema = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("event"), sequence: z.number().int().min(1) }),
    z.object({ kind: z.literal("step"), step: z.number().int().min(1) }),
    z.object({ kind: z.literal("failed-step") }),
  ])
  .meta({
    id: "ResetPoint",
    description:
      "Where the history is cut: after event `sequence`, before the `step`th step, or before the first step that failed for good.",
  });

const resetRequestSchema = z
  .object({ point: resetPointSchema, reason: z.string().max(1000).optional() })
  .meta({ id: "ResetRequest" });

const forkRequestSchema = z
  .object({ point: resetPointSchema, workflowType: z.string().min(1).max(255).optional() })
  .meta({ id: "ForkRequest" });

const resetResponseSchema = z
  .object({
    runId: z.string(),
    resetFromRunId: z.string(),
    kind: z.enum(["reset", "fork"]),
    workflowType: z.string(),
    eventSequence: z.number().int(),
    terminatedOriginal: z.boolean(),
    rescheduledSteps: z.array(z.string()),
  })
  .meta({ id: "ResetResponse" });

const resetPointListSchema = z
  .object({
    points: z.array(
      z.object({
        sequence: z.number().int(),
        eventType: z.string(),
        stepId: z.string().optional(),
        stepType: z.string().optional(),
        step: z.number().int().optional(),
      }),
    ),
  })
  .meta({ id: "ResetPointList" });

/**
 * The endpoints that copy a run's history up to a cut: reset points, reset and fork.
 */
export function createResetRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "get",
      path: "/v1/runs/{runId}/reset-points",
      operationId: "listResetPoints",
      summary: "List the events a reset or fork can cut the run's history after.",
      responses: {
        200: { description: "The cuts, oldest first.", schema: resetPointListSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The run's history was compacted or purged."),
      },
      async handle(request) {
        const points = await service.listResetPoints(request.namespaceId, runIdOf(request));
        return { status: 200, body: { points } };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/reset",
      operationId: "resetRun",
      audit: {
        action: "run.reset",
        describe: (_request, result) => ({
          details: { newRunId: (result.body as { runId?: unknown }).runId ?? null },
        }),
      },
      summary:
        "Replace the run with a new run whose history is copied up to a cut; an open run is terminated.",
      body: resetRequestSchema,
      responses: {
        201: { description: "The new run was started.", schema: resetResponseSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The history cannot be cut there."),
      },
      async handle(request) {
        const receipt = await service.resetRun(request.namespaceId, runIdOf(request), {
          point: request.parsedBody.point,
          reason: request.parsedBody.reason,
        });
        return { status: 201, body: receipt };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/fork",
      operationId: "forkRun",
      audit: {
        action: "run.fork",
        describe: (_request, result) => ({
          details: { newRunId: (result.body as { runId?: unknown }).runId ?? null },
        }),
      },
      summary:
        "Start a new run whose history is copied up to a cut, optionally under another workflow type.",
      body: forkRequestSchema,
      responses: {
        201: { description: "The new run was started.", schema: resetResponseSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The history cannot be cut there."),
      },
      async handle(request) {
        const receipt = await service.forkRun(request.namespaceId, runIdOf(request), {
          point: request.parsedBody.point,
          workflowType: request.parsedBody.workflowType,
        });
        return { status: 201, body: receipt };
      },
    }),
  ];
}
