import { z } from "zod";
import {
  InvalidScheduleError,
  PayloadDecodeError,
  ScheduleAlreadyExistsError,
  ScheduleNotFoundError,
  InvalidSearchAttributesError,
  InvalidStartPolicyError,
  SingletonRunOpenError,
  RunAlreadyClosedError,
  RunNotFoundError,
  RunNotOpenError,
} from "@dee/core";
import {
  VisibilityQueryError,
  InvalidResetPointError,
  InvalidBatchOperationError,
  BatchOperationNotFoundError,
  RunHistoryCompactedError,
  UnknownQueryError,
  UnknownUpdateError,
  UpdateRejectedError,
  WorkflowKeyConflictError,
  WorkflowNotLoadedError,
} from "@dee/core/internal";
import {
  DeadLetterNotFoundError,
  IdempotencyConflictError,
  InvalidCursorError,
  UnknownWorkflowTypeError,
} from "../run-service.ts";
import { InvalidBackfillError, QuarantinedTaskNotFoundError } from "../operations.ts";
import { InvalidApiKeyError, NamespaceNotFoundError } from "../api-keys.ts";
import { ApiKeyNotFoundError } from "../admin.ts";
import type { RouteResult } from "./route.ts";

/**
 * An error response ready to be written.
 */
export interface ErrorResult extends RouteResult {
  readonly body: { readonly error: { code: string; message: string; details?: unknown } };
}

/**
 * Maps an error thrown by a route to its HTTP response. Anything that is
 * not a known client error becomes an opaque 500.
 */
export function toErrorResult(error: unknown): ErrorResult {
  if (error instanceof z.ZodError) {
    return {
      status: 400,
      body: {
        error: {
          code: "validation_failed",
          message: "the request does not match the schema",
          details: error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
          })),
        },
      },
    };
  }
  if (error instanceof VisibilityQueryError) {
    return {
      status: 400,
      body: {
        error: {
          code: "invalid_query",
          message: error.message,
          details: { position: error.position },
        },
      },
    };
  }
  if (error instanceof SingletonRunOpenError) {
    return {
      status: 409,
      body: {
        error: {
          code: "singleton_open",
          message: error.message,
          details: { key: error.key, runId: error.runId ?? null },
        },
      },
    };
  }
  if (error instanceof InvalidStartPolicyError) {
    return {
      status: 400,
      body: { error: { code: "invalid_start_policy", message: error.message } },
    };
  }
  if (error instanceof InvalidSearchAttributesError) {
    return {
      status: 400,
      body: { error: { code: "invalid_search_attributes", message: error.message } },
    };
  }
  if (error instanceof ScheduleNotFoundError) {
    return {
      status: 404,
      body: { error: { code: "not_found", message: "schedule not found" } },
    };
  }
  if (error instanceof ScheduleAlreadyExistsError) {
    return { status: 409, body: { error: { code: "schedule_exists", message: error.message } } };
  }
  if (error instanceof InvalidScheduleError) {
    return { status: 400, body: { error: { code: "invalid_schedule", message: error.message } } };
  }
  if (error instanceof PayloadDecodeError) {
    return {
      status: 422,
      body: { error: { code: "payload_not_decodable", message: error.message } },
    };
  }
  if (error instanceof InvalidBackfillError) {
    return { status: 400, body: { error: { code: "invalid_backfill", message: error.message } } };
  }
  if (error instanceof QuarantinedTaskNotFoundError) {
    return {
      status: 404,
      body: { error: { code: "not_found", message: "quarantined task not found" } },
    };
  }
  if (error instanceof NamespaceNotFoundError) {
    return {
      status: 404,
      body: { error: { code: "namespace_not_found", message: error.message } },
    };
  }
  if (error instanceof ApiKeyNotFoundError) {
    return { status: 404, body: { error: { code: "not_found", message: error.message } } };
  }
  if (error instanceof InvalidApiKeyError) {
    return { status: 400, body: { error: { code: "invalid_key", message: error.message } } };
  }
  if (error instanceof DeadLetterNotFoundError) {
    return {
      status: 404,
      body: { error: { code: "not_found", message: "dead letter not found" } },
    };
  }
  if (error instanceof InvalidResetPointError) {
    return {
      status: 409,
      body: { error: { code: "invalid_reset_point", message: error.message } },
    };
  }
  if (error instanceof InvalidBatchOperationError) {
    return { status: 400, body: { error: { code: "invalid_batch", message: error.message } } };
  }
  if (error instanceof BatchOperationNotFoundError) {
    return { status: 404, body: { error: { code: "not_found", message: "batch not found" } } };
  }
  if (error instanceof RunNotFoundError) {
    return { status: 404, body: { error: { code: "not_found", message: "run not found" } } };
  }
  if (error instanceof UpdateRejectedError) {
    return { status: 400, body: { error: { code: "update_rejected", message: error.message } } };
  }
  if (error instanceof UnknownUpdateError) {
    return { status: 400, body: { error: { code: "unknown_update", message: error.message } } };
  }
  if (error instanceof UnknownQueryError) {
    return { status: 400, body: { error: { code: "unknown_query", message: error.message } } };
  }
  if (error instanceof RunHistoryCompactedError) {
    return { status: 409, body: { error: { code: "history_compacted", message: error.message } } };
  }
  if (error instanceof WorkflowNotLoadedError) {
    return {
      status: 501,
      body: { error: { code: "workflow_not_loaded", message: error.message } },
    };
  }
  if (error instanceof RunNotOpenError || error instanceof RunAlreadyClosedError) {
    return { status: 409, body: { error: { code: "run_closed", message: error.message } } };
  }
  if (error instanceof WorkflowKeyConflictError) {
    return {
      status: 409,
      body: { error: { code: "workflow_key_conflict", message: error.message } },
    };
  }
  if (error instanceof IdempotencyConflictError) {
    return {
      status: 409,
      body: { error: { code: "idempotency_conflict", message: error.message } },
    };
  }
  if (error instanceof UnknownWorkflowTypeError) {
    return {
      status: 400,
      body: { error: { code: "unknown_workflow_type", message: error.message } },
    };
  }
  if (error instanceof InvalidCursorError) {
    return { status: 400, body: { error: { code: "invalid_cursor", message: error.message } } };
  }
  return {
    status: 500,
    body: { error: { code: "internal", message: "the server could not process the request" } },
  };
}
