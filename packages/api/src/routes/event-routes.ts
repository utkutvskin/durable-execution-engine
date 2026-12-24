import { z } from "zod";
import { MAX_EVENT_BUFFER_MS } from "@dee/core/internal";
import type { RunService } from "../run-service.ts";
import { commonErrors, defineRoute, type Route } from "./route.ts";

const sendEventRequestSchema = z
  .object({
    name: z.string().min(1).max(255),
    key: z.string().max(1024).meta({ description: "The correlation key waits match on." }),
    payload: z.unknown().optional(),
    bufferMs: z.number().int().min(0).max(MAX_EVENT_BUFFER_MS).optional().meta({
      description:
        "How long the event stays deliverable to runs that wait for it later. Defaults to 3600000.",
    }),
  })
  .meta({ id: "SendEventRequest" });

const sendEventResponseSchema = z
  .object({
    eventId: z.uuid(),
    expiresAt: z.iso.datetime(),
    deliveredTo: z.array(z.object({ runId: z.uuid(), waitId: z.string() })),
    startedRunIds: z.array(z.uuid()),
  })
  .meta({ id: "SendEventResponse" });

const eventTriggerRequestSchema = z
  .object({
    eventName: z.string().min(1).max(255),
    key: z.string().max(1024).optional().meta({
      description: "Optional. Only events with exactly this correlation key start a run.",
    }),
    workflowType: z.string().min(1).max(255),
  })
  .meta({ id: "EventTriggerRequest" });

const eventTriggerSchema = z
  .object({
    id: z.uuid(),
    eventName: z.string(),
    key: z.string().optional(),
    workflowType: z.string(),
    queueName: z.string(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "EventTrigger" });

const eventTriggerListSchema = z
  .object({ triggers: z.array(eventTriggerSchema) })
  .meta({ id: "EventTriggerListResponse" });

function toTriggerBody(trigger: {
  readonly id: string;
  readonly eventName: string;
  readonly key: string | undefined;
  readonly workflowType: string;
  readonly queueName: string;
  readonly createdAt: Date;
}): z.infer<typeof eventTriggerSchema> {
  return {
    id: trigger.id,
    eventName: trigger.eventName,
    ...(trigger.key === undefined ? {} : { key: trigger.key }),
    workflowType: trigger.workflowType,
    queueName: trigger.queueName,
    createdAt: trigger.createdAt.toISOString(),
  };
}

/**
 * The external event endpoints: sending an event and the triggers that start runs on one.
 */
export function createEventRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/events",
      operationId: "sendEvent",
      summary:
        "Send an external event: delivered to the runs waiting for its name and key, buffered for runs that wait later, and starting the runs of matching triggers.",
      body: sendEventRequestSchema,
      responses: {
        202: {
          description: "The event was stored and delivered.",
          schema: sendEventResponseSchema,
        },
        ...commonErrors,
      },
      async handle(request) {
        const body = request.parsedBody;
        const receipt = await service.sendEvent(request.namespaceId, {
          eventName: body.name,
          key: body.key,
          payload: body.payload ?? null,
          ...(body.bufferMs === undefined ? {} : { bufferMs: body.bufferMs }),
        });
        return {
          status: 202,
          body: {
            eventId: receipt.eventId,
            expiresAt: receipt.expiresAt.toISOString(),
            deliveredTo: receipt.deliveredTo,
            startedRunIds: receipt.startedRunIds,
          },
        };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/event-triggers",
      operationId: "createEventTrigger",
      summary: "Register a trigger: every matching event starts a run of the workflow type.",
      body: eventTriggerRequestSchema,
      responses: {
        201: { description: "The trigger was registered.", schema: eventTriggerSchema },
        ...commonErrors,
      },
      async handle(request) {
        const body = request.parsedBody;
        const trigger = await service.createEventTrigger(request.namespaceId, {
          eventName: body.eventName,
          workflowType: body.workflowType,
          ...(body.key === undefined ? {} : { key: body.key }),
        });
        return { status: 201, body: toTriggerBody(trigger) };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/event-triggers",
      operationId: "listEventTriggers",
      summary: "List the namespace's event triggers, oldest first.",
      responses: {
        200: { description: "The triggers.", schema: eventTriggerListSchema },
        ...commonErrors,
      },
      async handle(request) {
        const triggers = await service.listEventTriggers(request.namespaceId);
        return { status: 200, body: { triggers: triggers.map(toTriggerBody) } };
      },
    }),
  ];
}
