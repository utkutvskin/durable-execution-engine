/**
 * The package name as declared in `package.json`, used by workspace
 * resolution tests to confirm this package is wired up correctly.
 */
export const packageName = "@dee/core";

export type { Codec } from "./event-store/codec.ts";
export { jsonCodec } from "./event-store/codec.ts";
export type {
  EncodedPayload,
  EncryptionCodecOptions,
  EncryptionKey,
  PayloadCodec,
} from "./codec/payload-codec.ts";
export {
  composePayloadCodecs,
  createEncryptionCodec,
  createGzipPayloadCodec,
  identityPayloadCodec,
  parseEncryptionKeys,
  PAYLOAD_ENVELOPE_KEY,
  PayloadDecodeError,
} from "./codec/payload-codec.ts";
export { UnsupportedEventError } from "./event-store/event-version.ts";
export { HISTORY_EXPORT_FORMAT, InvalidHistoryExportError } from "./replay/history-export.ts";
export type { ExportedEvent, HistoryExport } from "./replay/history-export.ts";
export { formatReplayResult, replayHistories } from "./replay/replay-histories.ts";
export type {
  HistoryReplayResult,
  HistoryToReplay,
  ReplayableWorkflow,
  ReplayHistoriesOptions,
  ReplayProblem,
  ReplayProblemKind,
  ReplayReport,
} from "./replay/replay-histories.ts";
export type {
  WorkflowContext,
  WorkflowHandler,
  CompensationHandler,
  QueryHandler,
  SelectResult,
  WaitForEventOptions,
  ChildHandle,
  ChildOptions,
  ParallelOptions,
  ParallelTask,
} from "./workflow/context.ts";
export { defineQuery, defineSignal } from "./workflow/define-signal.ts";
export type { QueryDefinition, SignalDefinition } from "./workflow/define-signal.ts";
export { defineStep } from "./workflow/define-step.ts";
export type { DefineStepOptions, StepDefinition } from "./workflow/define-step.ts";
export { defineWorkflow } from "./workflow/define-workflow.ts";
export type { DefineWorkflowOptions } from "./workflow/define-workflow.ts";
export { InvalidConcurrencyRuleError } from "./queue/concurrency-keys.ts";
export type { ConcurrencyRule } from "./queue/concurrency-keys.ts";
export {
  CancelledError,
  InvalidSleepDurationError,
  NonDeterminismError,
  StepFailedError,
  StepScheduleToCloseTimeoutError,
  VersionMismatchError,
  EventWaitTimeoutError,
  ChildLimitExceededError,
} from "./workflow/errors.ts";
export { ForbiddenApiError } from "./workflow/sandbox.ts";
export { systemClock, systemRandomSource } from "./workflow/sources.ts";
export type { ClockSource, RandomSource } from "./workflow/sources.ts";
export type { StepContext, StepHandler } from "./workflow/step-registry.ts";
export { createWorkflowRegistry } from "./workflow/workflow-registry.ts";
export type { WorkflowDefinition, WorkflowRegistry } from "./workflow/workflow-registry.ts";
export type { DequeueFeatures } from "./queue/dequeue-statement.ts";
export { createPool } from "./db/pool.ts";
export { withTransaction } from "./db/transaction.ts";
export type { CreatePoolOptions } from "./db/pool.ts";
export type { RecoveryMetrics, RecoveryMetricsSnapshot } from "./recovery/metrics.ts";
export type { DatabaseUrlEnv } from "./db/env.ts";
export type { Pool, PoolClient } from "pg";
export { DEFAULT_RETRY_POLICY, NonRetryableError } from "./retry/retry-policy.ts";
export type { RetryPolicy } from "./retry/retry-policy.ts";
export { StepHeartbeatTimeoutError, StepTimeoutError } from "./retry/timeout.ts";
export { InvalidScheduleError } from "./schedules/cron.ts";
export { ScheduleAlreadyExistsError, ScheduleNotFoundError } from "./schedules/schedule-manager.ts";
export type {
  BackfillOptions,
  CreateScheduleInput,
  CatchUpPolicy,
  OverlapPolicy,
  ScheduleManager,
  ScheduleRecord,
  ScheduleTickReport,
  ScheduleTrigger,
  ScheduleTriggerRecord,
  TriggerOutcome,
} from "./schedules/schedule-manager.ts";
export { defineUpdate } from "./workflow/define-update.ts";
export type {
  UpdateDefinition,
  UpdateHandler,
  UpdateReference,
  UpdateSpec,
  UpdateValidator,
} from "./workflow/define-update.ts";
export { RunNotFoundError, RunNotOpenError } from "./signals/signal-service.ts";
export type { SignalReceipt } from "./signals/signal-service.ts";
export { InvalidSearchAttributesError } from "./visibility/search-attributes.ts";
export type {
  SearchAttributes,
  SearchAttributeUpsert,
  SearchAttributeValue,
} from "./visibility/search-attributes.ts";
export { RunAlreadyClosedError } from "./cancellation/run-control.ts";
export type { CancelReceipt } from "./cancellation/run-control.ts";
export type { ParentClosePolicy } from "./event-store/events.ts";
export type { RetentionPolicy } from "./compaction/history-compactor.ts";
export { createDirectoryArchive } from "./retention/run-event-archive.ts";
export type {
  ArchivedEvent,
  ArchivedPartition,
  RunEventArchive,
} from "./retention/run-event-archive.ts";
export { InvalidRateLimitError } from "./quota/shared-rate-limiter.ts";
export type { KeyedRateLimitRule, RateLimitRule } from "./quota/shared-rate-limiter.ts";
export { InvalidStartPolicyError, SingletonRunOpenError } from "./run/start-policies.ts";
export type {
  DebounceStart,
  PendingStart,
  SingletonStart,
  SingletonWhenOpen,
} from "./run/start-policies.ts";
export { IdempotencyKeyConflictError } from "./run/start-run.ts";
export type { StartSpanOptions, TraceSpan, Tracing } from "./observability/tracing.ts";
export { createTracingProvider } from "./observability/provider.ts";
export type { TracingProvider, TracingProviderOptions } from "./observability/provider.ts";
export { createMetricsRegistry } from "./observability/metrics-registry.ts";
export type {
  Counter,
  Gauge,
  Histogram,
  Labels,
  MetricDefinition,
  MetricsRegistry,
} from "./observability/metrics-registry.ts";
export { createEngineMetrics } from "./observability/engine-metrics.ts";
export type {
  EngineMetrics,
  EngineMetricsOptions,
  TaskOutcome,
} from "./observability/engine-metrics.ts";
export { createLogger, createMaskingRedactor } from "./observability/logger.ts";
export type { LogFields, LogLevel, Logger, LoggerOptions } from "./observability/logger.ts";
export { createHealthChecks } from "./observability/health.ts";
export type { HealthChecks, HealthChecksOptions, ReadinessResult } from "./observability/health.ts";
export { defaultMigrationsDir, migrateDown, migrateUp, pendingMigrations } from "./db/migrator.ts";
export type { MigrateOptions, Migration } from "./db/migrator.ts";
export {
  DEFAULT_EMBEDDED_NAMESPACE,
  DEFAULT_EMBEDDED_QUEUE,
  NoOpenTransactionError,
  cancelWorkflow,
  signalWorkflow,
  startWorkflow,
} from "./embedded/transactional.ts";
export type {
  CancelWorkflowInput,
  EmbeddedOptions,
  SignalWorkflowInput,
  StartWorkflowInput,
  StartWorkflowResult,
} from "./embedded/transactional.ts";
export type {
  DemoApi,
  DemoContext,
  DemoReport,
  DemoRunClient,
  DemoRunSnapshot,
} from "./demo/demo-types.ts";
export { InvalidPriorityError, PRIORITY_RANGE } from "./run/priority.ts";
