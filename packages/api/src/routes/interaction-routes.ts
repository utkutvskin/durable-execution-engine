import { z } from "zod";
import { MAX_UPDATE_WAIT_MS } from "@dee/core/internal";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, errorResponse, type Route } from "./route.ts";
import { notFound, runIdOf } from "./shared.ts";

const signalIdSchema = z.string().min(1).max(255).optional().meta({
  description:
    "Optional. A deduplication id: a second signal with the same id in the run's continue-as-new chain is not recorded again.",
});

const signalRequestSchema = z
  .object({
    name: z.string().min(1).max(255),
    payload: z.unknown().optional(),
    signalId: signalIdSchema,
  })
  .meta({ id: "SignalRequest" });

const signalResponseSchema = z
  .object({
    runId: z.uuid().meta({
      description:
        "The run that received the signal: the current run of the chain when the addressed run continued as new.",
    }),
    sequenceNumber: z.number().int(),
    duplicate: z.boolean().meta({
      description: "True when the signal id was used before; nothing was recorded.",
    }),
  })
  .meta({ id: "SignalResponse" });

const signalWithStartRequestSchema = z
  .object({
    workflowType: z.string().min(1).max(255),
    workflowKey: z.string().min(1).max(255).meta({
      description:
        "The run's idempotency key. The run holding it is signalled; without one, a run is started first.",
    }),
    input: z.unknown().optional(),
    signal: z.object({
      name: z.string().min(1).max(255),
      payload: z.unknown().optional(),
      signalId: signalIdSchema,
    }),
  })
  .meta({ id: "SignalWithStartRequest" });

const signalWithStartResponseSchema = signalResponseSchema
  .extend({ created: z.boolean() })
  .meta({ id: "SignalWithStartResponse" });

const updateRequestSchema = z
  .object({
    argument: z.unknown().optional(),
    updateId: z.string().min(1).max(255).optional().meta({
      description: "Optional. A second call with the same id on the same run waits for the first.",
    }),
    waitMs: z.number().int().min(0).max(MAX_UPDATE_WAIT_MS).optional().meta({
      description: "How long to wait for the result. Defaults to 10000.",
    }),
  })
  .meta({ id: "UpdateRequest" });

const recordedErrorResponseSchema = z.looseObject({ name: z.string(), message: z.string() });

const updateResponseSchema = z
  .object({
    status: z.enum(["completed", "failed", "accepted"]),
    updateId: z.string(),
    sequenceNumber: z.number().int(),
    result: z.unknown().optional(),
    error: recordedErrorResponseSchema.optional(),
  })
  .meta({ id: "UpdateResponse" });

const queryParametersSchema = z.object({
  argument: z.string().max(65_536).optional().meta({
    description: "Optional. The query argument, encoded as JSON.",
  }),
});

const queryResponseSchema = z.object({ result: z.unknown() }).meta({ id: "QueryResponse" });

function parseQueryArgument(encoded: string | undefined): unknown {
  if (encoded === undefined) {
    return undefined;
  }
  try {
    return JSON.parse(encoded) as unknown;
  } catch {
    throw new z.ZodError([
      { code: "custom", path: ["argument"], message: "must be a JSON encoded value" },
    ]);
  }
}

const replayErrors = {
  409: errorResponse("The run is closed, or its history was compacted."),
  501: errorResponse("The api process was started without the module of the run's workflow."),
} as const;

/**
 * The endpoints that talk to a run: signals, updates and queries.
 */
export function createInteractionRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/signal",
      operationId: "signalRun",
      summary: "Send a signal to an open run.",
      body: signalRequestSchema,
      responses: {
        200: {
          description: "The signal was recorded, or its signal id was used before.",
          schema: signalResponseSchema,
        },
        ...commonErrors,
        404: notFound,
        409: errorResponse("The run and every run it continued as are closed."),
      },
      async handle(request) {
        const receipt = await service.signalRun(
          request.namespaceId,
          runIdOf(request),
          request.parsedBody.name,
          request.parsedBody.payload,
          request.parsedBody.signalId,
        );
        return { status: 200, body: receipt };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/signal-with-start",
      operationId: "signalWithStart",
      summary:
        "Signal the run that holds a workflow key, starting it first when no run holds the key.",
      body: signalWithStartRequestSchema,
      responses: {
        200: {
          description: "An existing run was signalled.",
          schema: signalWithStartResponseSchema,
        },
        201: {
          description: "The run was started and signalled.",
          schema: signalWithStartResponseSchema,
        },
        ...commonErrors,
        409: errorResponse(
          "The run of the key is closed, or the key holds a run of another workflow type.",
        ),
      },
      async handle(request) {
        const body = request.parsedBody;
        const receipt = await service.signalWithStart(request.namespaceId, {
          workflowType: body.workflowType,
          workflowKey: body.workflowKey,
          input: body.input,
          signalName: body.signal.name,
          payload: body.signal.payload,
          signalId: body.signal.signalId,
        });
        return { status: receipt.created ? 201 : 200, body: receipt };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/runs/{runId}/updates/{updateName}",
      operationId: "updateRun",
      summary:
        "Send a validated update to an open run and wait for its result. A rejected update writes nothing.",
      body: updateRequestSchema,
      responses: {
        200: {
          description:
            "The update ran: status completed with its result, or failed with what the handler threw.",
          schema: updateResponseSchema,
        },
        202: {
          description: "The update was accepted, but the wait ended before it ran.",
          schema: updateResponseSchema,
        },
        ...commonErrors,
        400: errorResponse(
          "The request is malformed, the run has no such update, or its validator rejected the argument.",
        ),
        404: notFound,
        ...replayErrors,
      },
      async handle(request) {
        const outcome = await service.updateRun(
          request.namespaceId,
          runIdOf(request),
          request.params["updateName"] ?? "",
          request.parsedBody.argument ?? null,
          {
            ...(request.parsedBody.updateId === undefined
              ? {}
              : { updateId: request.parsedBody.updateId }),
            ...(request.parsedBody.waitMs === undefined
              ? {}
              : { waitMs: request.parsedBody.waitMs }),
          },
        );
        return { status: outcome.status === "accepted" ? 202 : 200, body: outcome };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/runs/{runId}/queries/{queryName}",
      operationId: "queryRun",
      summary: "Answer a query from the run's current state. Writes nothing.",
      query: queryParametersSchema,
      responses: {
        200: { description: "The query's answer.", schema: queryResponseSchema },
        ...commonErrors,
        400: errorResponse("The request is malformed or the run has no such query."),
        404: notFound,
        ...replayErrors,
      },
      async handle(request) {
        const result = await service.queryRun(
          request.namespaceId,
          runIdOf(request),
          request.params["queryName"] ?? "",
          parseQueryArgument(request.parsedQuery.argument),
        );
        return { status: 200, body: { result: result ?? null } };
      },
    }),
  ];
}
