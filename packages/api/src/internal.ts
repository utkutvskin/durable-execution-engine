/**
 * The parts of `@dee/api` the other engine packages are built from. They are
 * not covered by `docs/STABILITY.md` and can change in any release.
 *
 * @packageDocumentation
 */

export { LAST_USED_RESOLUTION_MS, scopeAllows } from "./api-keys.ts";
export { ApiKeyNotFoundError, createAdminService } from "./admin.ts";
export type {
  AdminService,
  ApiKeyView,
  AuditEntryView,
  IssuedKeyView,
  NamespaceView,
  QuotaView,
} from "./admin.ts";
export { createAdminRoutes } from "./admin-routes.ts";
export { MAX_AUDIT_PAGE, createAuditLog } from "./audit-log.ts";
export type { AuditEntry, AuditEntryInput, AuditLog, AuditQuery } from "./audit-log.ts";
export { buildOpenApiDocument } from "./openapi.ts";
export type { OpenApiOptions } from "./openapi.ts";
export { validateOpenApiDocument } from "./openapi-validator.ts";
export { createQuotaGuard } from "./quota-guard.ts";
export type { QuotaGuard, QuotaGuardOptions, Rejection, RequestKind } from "./quota-guard.ts";
export {
  InvalidBackfillError,
  MAX_BACKFILL_TRIGGERS,
  QuarantinedTaskNotFoundError,
  createOperations,
} from "./operations.ts";
export type {
  BackfillRequest,
  CreateScheduleRequest,
  Operations,
  OperationsOptions,
  PauseDescription,
  PauseRequest,
  QuarantinedTaskDescription,
  ScheduleDescription,
  TriggerDescription,
} from "./operations.ts";
export { createRoutes } from "./routes.ts";
export { toErrorResult } from "./routes/errors.ts";
export type { ErrorResult } from "./routes/errors.ts";
export { commonErrors, defineRoute, errorResponse } from "./routes/route.ts";
export type {
  AuditDescription,
  AuditSpec,
  RawRequest,
  ResponseSpec,
  Route,
  RouteDefinition,
  RouteResult,
} from "./routes/route.ts";
export {
  DeadLetterNotFoundError,
  IdempotencyConflictError,
  InvalidCursorError,
  UnknownWorkflowTypeError,
  DEFAULT_PAGE_LIMIT,
  DEFAULT_READ_YOUR_WRITES_MS,
  MAX_PAGE_LIMIT,
  createRunService,
} from "./run-service.ts";
export type {
  DeadLetterPage,
  DeadLetterSummary,
  HistoryEntry,
  HistoryPage,
  PageInput,
  HistorySlice,
  NamespaceDescription,
  ListRunsInput,
  RunDescription,
  RunPage,
  RunService,
  RunServiceOptions,
  ResetRequest,
  StartBatchRequest,
  RunSummary,
  StartRunInput,
  StartRunResult,
} from "./run-service.ts";
export { createApiHandler, createApiServerFromParts } from "./server.ts";
export type { ApiHandler, ApiParts } from "./server.ts";
