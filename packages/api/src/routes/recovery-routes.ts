import { z } from "zod";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type RawRequest, type Route } from "./route.ts";
import { pageQuerySchema } from "./shared.ts";

const deadLetterSchema = z
  .object({
    id: z.uuid(),
    runId: z.uuid(),
    stepId: z.string(),
    attempts: z.number().int(),
    error: z.object({ name: z.string(), message: z.string() }),
    reason: z.string(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "DeadLetter" });

const deadLetterListSchema = z
  .object({ deadLetters: z.array(deadLetterSchema), nextCursor: z.string().optional() })
  .meta({ id: "DeadLetterListResponse" });

const requeueResponseSchema = z.object({ taskId: z.uuid() }).meta({ id: "RequeueResponse" });

const quarantinedTaskSchema = z
  .object({
    taskId: z.uuid(),
    runId: z.uuid(),
    queueName: z.string(),
    taskType: z.string(),
    reclaimCount: z.number().int(),
    quarantinedAt: z.iso.datetime(),
    reason: z.string(),
  })
  .meta({ id: "QuarantinedTask" });

const quarantinedTaskListSchema = z
  .object({ tasks: z.array(quarantinedTaskSchema) })
  .meta({ id: "QuarantinedTaskList" });

const releaseResponseSchema = z
  .object({ taskId: z.uuid(), runId: z.uuid() })
  .meta({ id: "ReleaseResponse" });

function deadLetterIdOf(request: RawRequest): string {
  return request.params["deadLetterId"] ?? "";
}

const deadLetterNotFound = errorResponse(
  "The dead letter does not exist in the caller's namespace or was requeued already.",
);

/**
 * The endpoints an operator recovers failed tasks with: dead letters and quarantined tasks.
 */
export function createRecoveryRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "get",
      path: "/v1/dead-letters",
      operationId: "listDeadLetters",
      summary: "List the step tasks that ran out of attempts and wait for an operator.",
      query: pageQuerySchema,
      responses: {
        200: { description: "The dead letters, oldest first.", schema: deadLetterListSchema },
        ...commonErrors,
      },
      async handle(request) {
        const page = await service.listDeadLetters(request.namespaceId, request.parsedQuery);
        return { status: 200, body: page };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/dead-letters/{deadLetterId}/requeue",
      operationId: "requeueDeadLetter",
      audit: { action: "dead_letter.requeue" },
      summary: "Put a dead lettered step task back on its queue with a fresh retry budget.",
      responses: {
        200: { description: "The step task was enqueued again.", schema: requeueResponseSchema },
        ...commonErrors,
        404: deadLetterNotFound,
      },
      async handle(request) {
        const receipt = await service.requeueDeadLetter(
          request.namespaceId,
          deadLetterIdOf(request),
        );
        return { status: 200, body: receipt };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/quarantined-tasks",
      operationId: "listQuarantinedTasks",
      summary: "List the tasks that are no longer delivered until an operator releases them.",
      responses: {
        200: {
          description: "The quarantined tasks, oldest first.",
          schema: quarantinedTaskListSchema,
        },
        ...commonErrors,
      },
      async handle(request) {
        const tasks = await service.listQuarantinedTasks(request.namespaceId);
        return { status: 200, body: { tasks } };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/quarantined-tasks/{taskId}/release",
      operationId: "releaseQuarantinedTask",
      summary: "Put a quarantined task back on its queue with a fresh reclaim budget.",
      audit: {
        action: "task.release",
        describe: (_request, result) => ({
          details: { runId: (result.body as { runId?: unknown }).runId ?? null },
        }),
      },
      responses: {
        200: { description: "The task was released.", schema: releaseResponseSchema },
        ...commonErrors,
        404: errorResponse(
          "The task is not quarantined in the caller's namespace, or was released already.",
        ),
      },
      async handle(request) {
        const receipt = await service.releaseQuarantinedTask(
          request.namespaceId,
          request.params["taskId"] ?? "",
        );
        return { status: 200, body: receipt };
      },
    }),
  ];
}
