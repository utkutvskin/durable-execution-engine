import { z } from "zod";
import { MAX_PAGE_LIMIT } from "../run-service.ts";
import { errorResponse, type RawRequest } from "./route.ts";

/**
 * What a pause holds back.
 */
export const pauseScopeSchema = z.enum(["namespace", "queue", "run"]);

/**
 * A pause, as run descriptions and the pause endpoints show it.
 */
export const pauseSchema = z
  .object({
    scope: pauseScopeSchema,
    queueName: z.string().nullable(),
    runId: z.uuid().nullable(),
    reason: z.string().nullable(),
    pausedAt: z.iso.datetime(),
  })
  .meta({ id: "Pause" });

/**
 * The query of a paged list: how many entries and where to continue.
 */
export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
  cursor: z.string().min(1).optional(),
});

/**
 * The 404 of every endpoint that names a run.
 */
export const notFound = errorResponse("The run does not exist in the caller's namespace.");

/**
 * The request body when it is an object, else an empty one; for audit entries.
 */
export function bodyOf(request: RawRequest): Readonly<Record<string, unknown>> {
  return typeof request.body === "object" && request.body !== null && !Array.isArray(request.body)
    ? (request.body as Record<string, unknown>)
    : {};
}

/**
 * The run a request names in its path.
 */
export function runIdOf(request: RawRequest): string {
  return request.params["runId"] ?? "";
}
