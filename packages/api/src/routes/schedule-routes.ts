import { z } from "zod";
import { OVERLAP_POLICIES } from "@dee/core/internal";
import { MAX_PAGE_LIMIT, type RunService } from "../run-service.ts";
import { MAX_BACKFILL_TRIGGERS } from "../operations.ts";
import {
  commonErrors,
  defineRoute,
  errorResponse,
  type RawRequest,
  type Route,
  type RouteResult,
} from "./route.ts";
import { bodyOf } from "./shared.ts";

const overlapPolicySchema = z.enum(OVERLAP_POLICIES).meta({
  description:
    "What a trigger does while a run of the schedule is open: skip it, buffer the latest one, cancel the open run and start after it, or start anyway.",
});

const scheduleSchema = z
  .object({
    scheduleId: z.uuid(),
    name: z.string(),
    cronExpression: z.string(),
    timeZone: z.string(),
    workflowType: z.string(),
    input: z.unknown(),
    overlapPolicy: overlapPolicySchema,
    catchUpPolicy: z.enum(["latest_only", "all"]),
    catchUpWindowMs: z.number().int().nullable(),
    state: z.enum(["ACTIVE", "PAUSED", "ERRORED"]),
    error: z.string().nullable(),
    queueName: z.string(),
    nextFireAt: z.iso.datetime().nullable(),
    lastFiredAt: z.iso.datetime().nullable(),
    bufferedFor: z.iso.datetime().nullable(),
  })
  .meta({ id: "Schedule" });

const createScheduleRequestSchema = z
  .object({
    name: z.string().min(1).max(255),
    cronExpression: z.string().min(1).max(255),
    workflowType: z.string().min(1).max(255),
    input: z.unknown().optional(),
    timeZone: z.string().min(1).max(64).optional(),
    overlapPolicy: overlapPolicySchema.optional(),
    catchUpPolicy: z.enum(["latest_only", "all"]).optional(),
    catchUpWindowMs: z.number().int().positive().optional(),
    startAt: z.iso.datetime().optional(),
  })
  .meta({ id: "CreateScheduleRequest" });

const scheduleListSchema = z
  .object({ schedules: z.array(scheduleSchema) })
  .meta({ id: "ScheduleList" });

const triggerSchema = z
  .object({
    scheduledFor: z.iso.datetime(),
    outcome: z.enum(["STARTED", "SKIPPED", "BUFFERED"]),
    runId: z.uuid().nullable(),
    cancelledRunIds: z.array(z.uuid()).optional(),
  })
  .meta({ id: "ScheduleTrigger" });

const triggerListSchema = z
  .object({ triggers: z.array(triggerSchema) })
  .meta({ id: "ScheduleTriggerList" });

const triggerQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
});

const backfillRequestSchema = z
  .object({
    from: z.iso.datetime(),
    to: z.iso.datetime(),
    overlapPolicy: overlapPolicySchema.optional(),
  })
  .meta({ id: "BackfillRequest" });

function scheduleIdOfResult(result: RouteResult): string | null {
  const body = result.body as { scheduleId?: unknown };
  return typeof body.scheduleId === "string" ? body.scheduleId : null;
}

function scheduleIdOf(request: RawRequest): string {
  return request.params["scheduleId"] ?? "";
}

const scheduleNotFound = errorResponse("The schedule does not exist in the caller's namespace.");

/**
 * The schedule endpoints.
 */
export function createScheduleRoutes(service: RunService): readonly Route[] {
  return [
    defineRoute({
      method: "post",
      path: "/v1/schedules",
      operationId: "createSchedule",
      audit: {
        action: "schedule.create",
        describe: (request, result) => ({
          target: scheduleIdOfResult(result),
          details: bodyOf(request),
        }),
      },
      summary: "Create a cron schedule that starts a run of a workflow type at every match.",
      body: createScheduleRequestSchema,
      responses: {
        201: { description: "The schedule was created.", schema: scheduleSchema },
        ...commonErrors,
        409: errorResponse("A schedule with this name exists in the namespace."),
      },
      async handle(request) {
        return {
          status: 201,
          body: await service.createSchedule(request.namespaceId, request.parsedBody),
        };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/schedules",
      operationId: "listSchedules",
      summary: "List the namespace's schedules by name.",
      responses: {
        200: { description: "The schedules.", schema: scheduleListSchema },
        ...commonErrors,
      },
      async handle(request) {
        return {
          status: 200,
          body: { schedules: await service.listSchedules(request.namespaceId) },
        };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/schedules/{scheduleId}",
      operationId: "getSchedule",
      summary: "Describe one schedule.",
      responses: {
        200: { description: "The schedule.", schema: scheduleSchema },
        ...commonErrors,
        404: scheduleNotFound,
      },
      async handle(request) {
        return {
          status: 200,
          body: await service.getSchedule(request.namespaceId, scheduleIdOf(request)),
        };
      },
    }),
    defineRoute({
      method: "get",
      path: "/v1/schedules/{scheduleId}/triggers",
      operationId: "listScheduleTriggers",
      summary: "List the latest triggers of a schedule and what became of them, newest first.",
      query: triggerQuerySchema,
      responses: {
        200: { description: "The triggers.", schema: triggerListSchema },
        ...commonErrors,
        404: scheduleNotFound,
      },
      async handle(request) {
        const triggers = await service.listScheduleTriggers(
          request.namespaceId,
          scheduleIdOf(request),
          request.parsedQuery.limit,
        );
        return { status: 200, body: { triggers } };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/schedules/{scheduleId}/pause",
      operationId: "pauseSchedule",
      audit: { action: "schedule.pause" },
      summary: "Pause a schedule. It starts nothing, not even a buffered trigger, until resumed.",
      responses: {
        200: { description: "The paused schedule.", schema: scheduleSchema },
        ...commonErrors,
        404: scheduleNotFound,
      },
      async handle(request) {
        return {
          status: 200,
          body: await service.pauseSchedule(request.namespaceId, scheduleIdOf(request)),
        };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/schedules/{scheduleId}/resume",
      operationId: "resumeSchedule",
      audit: { action: "schedule.resume" },
      summary:
        "Resume a schedule from the next match after now. Missed triggers are not made up; backfill them.",
      responses: {
        200: { description: "The resumed schedule.", schema: scheduleSchema },
        ...commonErrors,
        404: scheduleNotFound,
      },
      async handle(request) {
        return {
          status: 200,
          body: await service.resumeSchedule(request.namespaceId, scheduleIdOf(request)),
        };
      },
    }),
    defineRoute({
      method: "post",
      path: "/v1/schedules/{scheduleId}/backfill",
      operationId: "backfillSchedule",
      audit: { action: "schedule.backfill" },
      summary: `Handle every trigger in [from, to) once, at most ${String(MAX_BACKFILL_TRIGGERS)}. Repeating a backfill starts nothing new.`,
      body: backfillRequestSchema,
      responses: {
        200: {
          description: "The triggers this call handled; those handled before are left out.",
          schema: triggerListSchema,
        },
        ...commonErrors,
        404: scheduleNotFound,
      },
      async handle(request) {
        const triggers = await service.backfillSchedule(
          request.namespaceId,
          scheduleIdOf(request),
          request.parsedBody,
        );
        return { status: 200, body: { triggers } };
      },
    }),
  ];
}
