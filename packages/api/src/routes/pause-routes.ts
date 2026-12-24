import { z } from "zod";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type Route } from "./route.ts";
import { bodyOf, notFound, pauseSchema, pauseScopeSchema } from "./shared.ts";

const pauseRequestSchema = z
  .object({
    scope: pauseScopeSchema,
    queueName: z.string().min(1).max(255).optional().meta({
      description: "The queue of a queue pause, as tasks carry it. Defaults to the api's queue.",
    }),
    runId: z.uuid().optional().meta({ description: "The run of a run pause." }),
    reason: z.string().max(1000).optional(),
  })
  .refine((request) => request.scope !== "run" || request.runId !== undefined, {
    message: "a run pause needs a runId",
    path: ["runId"],
  })
  .meta({ id: "PauseRequest" });

const pauseResponseSchema = z
  .object({ pause: pauseSchema, created: z.boolean() })
  .meta({ id: "PauseResponse" });

const resumeResponseSchema = z.object({ resumed: z.boolean() }).meta({ id: "ResumeResponse" });

const pauseListSchema = z.object({ pauses: z.array(pauseSchema) }).meta({ id: "PauseList" });

function pauseTargetOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const request = body as { scope?: unknown; runId?: unknown; queueName?: unknown };
  if (request.scope === "run" && typeof request.runId === "string") {
    return `run:${request.runId}`;
  }
  if (request.scope === "queue") {
    return `queue:${typeof request.queueName === "string" ? request.queueName : ""}`;
  }
  return "namespace";
}

/**
 * The endpoints that pause and resume a run, a queue or the namespace.
 */
export function createPauseRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/pauses",
      operationId: "pause",
      audit: {
        action: "pause.create",
        describe: (request) => ({ target: pauseTargetOf(request.body), details: bodyOf(request) }),
      },
      summary:
        "Pause a run, a queue or the namespace. Held tasks stay queued and timers still fire into them.",
      body: pauseRequestSchema,
      responses: {
        200: {
          description: "It was paused already; the first pause stays.",
          schema: pauseResponseSchema,
        },
        201: { description: "The pause was created.", schema: pauseResponseSchema },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The run is closed."),
      },
      async handle(request) {
        const receipt = await service.pause(request.namespaceId, request.parsedBody);
        return { status: receipt.created ? 201 : 200, body: receipt };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/pauses/resume",
      operationId: "resume",
      audit: {
        action: "pause.resume",
        describe: (request) => ({ target: pauseTargetOf(request.body), details: bodyOf(request) }),
      },
      summary: "Resume a paused run, queue or namespace. The next poll leases its held tasks.",
      body: pauseRequestSchema,
      responses: {
        200: {
          description: "resumed is false when the target was not paused.",
          schema: resumeResponseSchema,
        },
        ...commonErrors,
      },
      async handle(request) {
        return {
          status: 200,
          body: await service.resume(request.namespaceId, request.parsedBody),
        };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/pauses",
      operationId: "listPauses",
      summary: "List the namespace's pauses, oldest first.",
      responses: {
        200: { description: "The pauses.", schema: pauseListSchema },
        ...commonErrors,
      },
      async handle(request) {
        return { status: 200, body: { pauses: await service.listPauses(request.namespaceId) } };
      },
    }),
  ];
}
