/**
 * The parts of `@dee/core` the other engine packages are built from. They are
 * not covered by `docs/STABILITY.md` and can change in any release.
 *
 * @packageDocumentation
 */

export {
  createGzipCodec,
  createSizeLimitedCodec,
  DEFAULT_MAX_PAYLOAD_BYTES,
  maskSensitiveFields,
} from "./event-store/codec.ts";
export { ENCRYPTION_CODEC_ID, GZIP_CODEC_ID, isEncodedPayload } from "./codec/payload-codec.ts";
export { decodeEventPayloads, encodeEventPayloads } from "./codec/event-payloads.ts";
export { appendEventsOnClient, createPostgresEventStore } from "./event-store/event-store.ts";
export type { EventStore, StoredEvent } from "./event-store/event-store.ts";
export { ConcurrencyError, PayloadTooLargeError } from "./event-store/errors.ts";
export {
  CURRENT_EVENT_VERSION,
  currentEventReader,
  KNOWN_EVENT_TYPES,
  readVersionedEvent,
} from "./event-store/event-version.ts";
export type { EventReader } from "./event-store/event-version.ts";
export {
  createHistoryExport,
  HISTORY_EXPORT_FORMAT_VERSION,
  parseHistoryExport,
} from "./replay/history-export.ts";
export type { HistoryExportInputEvent, ParsedHistory } from "./replay/history-export.ts";
export { replayHistoriesWithReader } from "./replay/replay-histories.ts";
export {
  runCompletedEventSchema,
  runCancelledEventSchema,
  runFailedEventSchema,
  runStartedEventSchema,
  runTerminatedEventSchema,
  runTimedOutEventSchema,
  searchAttributesUpsertedEventSchema,
  stepCompletedEventSchema,
  stepFailedEventSchema,
  stepScheduledEventSchema,
  timerFiredEventSchema,
  timerStartedEventSchema,
  updateAcceptedEventSchema,
  updateCompletedEventSchema,
  workflowEventSchema,
  childCompletedEventSchema,
  childFailedEventSchema,
  childStartedEventSchema,
  parentClosePolicySchema,
} from "./event-store/events.ts";
export type { WorkflowEvent } from "./event-store/events.ts";
export type {
  CompleteUpdateCommand,
  CompleteRunCommand,
  FailRunCommand,
  ScheduleStepCommand,
  StartTimerCommand,
  WorkflowCommand,
  UpsertSearchAttributesCommand,
  CarriedSignal,
  WaitForEventCommand,
  StartChildCommand,
} from "./workflow/commands.ts";
export { runDecisionLoop, replayHistory } from "./workflow/decision-loop.ts";
export { DEFAULT_MAX_CHILDREN } from "./workflow/replay-work.ts";
export type {
  DecisionLoopOptions,
  DecisionResult,
  ReplayOutcome,
  HistoryWarning,
} from "./workflow/decision-loop.ts";
export { InvalidTransitionError } from "./run/errors.ts";
export {
  assertRunAcceptsCommand,
  assertTransition,
  isTerminalState,
  RUN_STATES,
  RUN_STATE_TRANSITIONS,
} from "./run/state-machine.ts";
export type { RunState } from "./run/state-machine.ts";
export {
  applyEventToProjection,
  createInitialProjection,
  foldRunEvents,
} from "./run/projection.ts";
export type { RunProjection } from "./run/projection.ts";
export { rebuildProjection, refreshProjection } from "./run/projection-store.ts";
export { insertRunStatement } from "./run/insert-run.ts";
export type { InsertRunFields, InsertRunInput, InsertedRunRow } from "./run/insert-run.ts";
export {
  MAX_CONCURRENCY_KEY_LENGTH,
  readConcurrencyBacklog,
  readRunConcurrency,
  requeueWithConcurrency,
  resolveConcurrency,
  validateConcurrencyRule,
} from "./queue/concurrency-keys.ts";
export type {
  ConcurrencyAssignment,
  ConcurrencyBacklogEntry,
  ResolvedConcurrency,
  RunConcurrencyState,
} from "./queue/concurrency-keys.ts";
export { deserializeError, serializeError } from "./workflow/error-serialization.ts";
export type { SerializedError } from "./workflow/error-serialization.ts";
export {
  EXECUTION_TIMEOUT_TIMER_ID,
  RUN_TIMEOUT_TIMER_ID,
  applyRunTimeoutsOnClient,
  timeOutRunOnClient,
  validateTimeoutMs,
} from "./timeouts/run-timeouts.ts";
export {
  RunHistoryCompactedError,
  WorkflowKeyConflictError,
  createRunInteractions,
  signalRunOnClient,
  signalWithStartOnClient,
} from "./signals/signal-service.ts";
export { runRegisteredWorkflowInMemory, runWorkflowInMemory } from "./workflow/run-workflow.ts";
export type { RunWorkflowOptions, RunWorkflowResult } from "./workflow/run-workflow.ts";
export { createStepRegistry, detachedStepContext } from "./workflow/step-registry.ts";
export type { StepRegistry } from "./workflow/step-registry.ts";
export { TASK_TYPES, createTaskQueue, taskQueueName } from "./queue/task-queue.ts";
export { ALL_DEQUEUE_FEATURES } from "./queue/dequeue-statement.ts";
export type {
  LeaseRef,
  DequeueOptions,
  EnqueueInput,
  LeasedTask,
  TaskQueue,
  TaskType,
} from "./queue/task-queue.ts";
export { createResultRecorder } from "./idempotency/recorder.ts";
export type {
  CompleteStepTaskInput,
  CompletedStepTask,
  DecisionStickyClaim,
  SettledStepTask,
  RecordStepResultInput,
  RecordWorkflowTaskResultInput,
  RecordedStepResult,
  RecordedWorkflowTaskResult,
  ResultRecorder,
  StepOutcome,
  ResultRecorderOptions,
} from "./idempotency/recorder.ts";
export { DEFAULT_ACQUIRE_TIMEOUT_MS } from "./db/pool.ts";
export { rollbackQuietly, withClient } from "./db/transaction.ts";
export { enqueueStepTaskOnClient } from "./queue/step-task-enqueue.ts";
export type { StepTaskEnqueueInput } from "./queue/step-task-enqueue.ts";
export { createSessionConnector } from "./db/session.ts";
export type { SessionConnection, SessionConnector, SessionConnectorOptions } from "./db/session.ts";
export {
  DEFAULT_POISON_THRESHOLD,
  MAX_RECOVERY_BACKOFF_MS,
  createJanitor,
} from "./recovery/janitor.ts";
export type {
  Janitor,
  JanitorOptions,
  QuarantinedTask,
  ReclaimedTask,
  RecoverStalledRunsOptions,
  RecoverWaitingRunsOptions,
  StalledRun,
  StalledRunOptions,
  SweepReport,
} from "./recovery/janitor.ts";
export { markRunWaiting } from "./recovery/run-waiting.ts";
export type { RunWaitingMark, WaitingOn } from "./recovery/run-waiting.ts";
export { createRecoveryMetrics } from "./recovery/metrics.ts";
export { resolveDatabaseUrl, resolveReadDatabaseUrl } from "./db/env.ts";
export type { ReadDatabaseUrlEnv } from "./db/env.ts";
export {
  computeBackoffMs,
  decideRetry,
  isNonRetryable,
  resolveRetryPolicy,
} from "./retry/retry-policy.ts";
export type { GiveUpReason, RetryDecision } from "./retry/retry-policy.ts";
export {
  enforceWorkflowTimeout,
  runWithDeadlines,
  runWithTimeout,
  workflowDeadline,
} from "./retry/timeout.ts";
export type {
  Deadline,
  Deadlines,
  TimeoutTimers,
  WorkflowTimeoutOutcome,
} from "./retry/timeout.ts";
export { createHeartbeatStore } from "./retry/heartbeats.ts";
export type { HeartbeatStore, RecordHeartbeatInput, StepHeartbeat } from "./retry/heartbeats.ts";
export { createAttemptLog } from "./retry/attempt-log.ts";
export type { AttemptLog, RecordAttemptFailureInput } from "./retry/attempt-log.ts";
export { createDeadLetterQueue, requeueDeadLetterOnClient } from "./retry/dead-letters.ts";
export type {
  AddDeadLetterInput,
  DeadLetter,
  DeadLetterQueue,
  DeadLetterReason,
  ListDeadLettersOptions,
} from "./retry/dead-letters.ts";
export { createStepTaskProcessor } from "./retry/step-task-processor.ts";
export type {
  StepTaskOutcome,
  StepTaskPayload,
  StepTaskProcessor,
  StepTaskProcessorOptions,
  StepFollowUp,
} from "./retry/step-task-processor.ts";
export { createMonotonicClock } from "./timers/monotonic-clock.ts";
export type { MonotonicClock } from "./timers/monotonic-clock.ts";
export { createTimerScheduler, insertTimerOnClient } from "./timers/timer-scheduler.ts";
export type {
  CatchUpReport,
  FiredTimer,
  ScheduleTimerInput,
  TickReport,
  TimerScheduler,
  TimerSchedulerOptions,
} from "./timers/timer-scheduler.ts";
export { cronTimesBetween, nextCronTime, parseCron } from "./schedules/cron.ts";
export type { CronSchedule } from "./schedules/cron.ts";
export { OVERLAP_POLICIES, createScheduleManager } from "./schedules/schedule-manager.ts";
export type { ScheduleManagerOptions } from "./schedules/schedule-manager.ts";
export { createPauseControl } from "./pause/pauses.ts";
export type {
  PauseControl,
  PauseReceipt,
  PauseRecord,
  PauseScope,
  PauseTarget,
} from "./pause/pauses.ts";
export { UnknownQueryError, runQuery } from "./workflow/query.ts";
export { UnknownUpdateError, UpdateRejectedError } from "./workflow/define-update.ts";
export {
  DEFAULT_UPDATE_WAIT_MS,
  MAX_UPDATE_WAIT_MS,
  WorkflowNotLoadedError,
  acceptUpdateOnClient,
  awaitUpdateOutcome,
  updateWaitMs,
} from "./signals/update-service.ts";
export type {
  UpdateAcceptOptions,
  UpdateCallOptions,
  UpdateOutcome,
  UpdateReceipt,
  UpdateWaitOptions,
} from "./signals/update-service.ts";
export type {
  RunInteractions,
  RunInteractionsOptions,
  SignalOptions,
  SignalWithStartInput,
  SignalWithStartReceipt,
} from "./signals/signal-service.ts";
export {
  DEFAULT_EVENT_BUFFER_MS,
  MAX_EVENT_BUFFER_MS,
  createEventService,
  sendEventOnClient,
} from "./events/external-events.ts";
export type {
  CreateEventTriggerInput,
  EventDelivery,
  EventService,
  EventServiceOptions,
  EventTrigger,
  SendEventInput,
  SendEventReceipt,
  TriggeredRunInput,
} from "./events/external-events.ts";
export {
  BUILT_IN_VISIBILITY_FIELDS,
  MAX_MEMO_BYTES,
  MAX_SEARCH_ATTRIBUTES,
  MAX_SEARCH_ATTRIBUTE_NAME_LENGTH,
  MAX_SEARCH_ATTRIBUTE_STRING_LENGTH,
  mergeSearchAttributes,
  validateMemo,
  validateSearchAttributes,
  validateSearchAttributeUpsert,
} from "./visibility/search-attributes.ts";
export {
  MAX_QUERY_COMPARISONS,
  MAX_QUERY_DEPTH,
  MAX_QUERY_LENGTH,
  VisibilityQueryError,
  compileVisibilityQuery,
  isBuiltInVisibilityField,
} from "./visibility/visibility-query.ts";
export type { CompiledVisibilityQuery } from "./visibility/visibility-query.ts";
export { createRunControl, terminateRunOnClient } from "./cancellation/run-control.ts";
export type {
  RunControl,
  RunControlOptions,
  TerminateReceipt,
} from "./cancellation/run-control.ts";
export { closeRunIfTerminal } from "./cancellation/close-run.ts";
export { commandToEvent } from "./workflow/command-events.ts";
export { createChildRunOnClient } from "./children/child-runs.ts";
export { lockRunWithParent } from "./children/run-locks.ts";
export type { LockedRun } from "./children/run-locks.ts";
export { requestCancellationOnClient } from "./cancellation/request-cancellation.ts";
export { createContinuedRunOnClient } from "./continuation/continued-run.ts";
export { findCurrentRun, readRunChain } from "./continuation/run-chain.ts";
export type { ChainRun } from "./continuation/run-chain.ts";
export { createHistoryCompactor } from "./compaction/history-compactor.ts";
export type {
  CompactionReport,
  CompactionResult,
  HistoryCompactor,
  HistoryCompactorOptions,
} from "./compaction/history-compactor.ts";
export { readSnapshotOnClient } from "./compaction/snapshot.ts";
export { retireFinishedTasks } from "./retention/task-retirement.ts";
export type { RetireFinishedTasksOptions } from "./retention/task-retirement.ts";
export {
  clearNamespaceRetention,
  createRetentionSweeper,
  DEFAULT_FINISHED_TASK_GRACE_MS,
  setNamespaceRetention,
} from "./retention/retention-sweeper.ts";
export type {
  NamespacePurge,
  PurgedRows,
  PurgeReport,
  RetentionReport,
  RetentionSweeper,
  RetentionSweeperOptions,
} from "./retention/retention-sweeper.ts";
export {
  createPartitionMaintainer,
  DEFAULT_PARTITION_AHEAD_DAYS,
  DEFAULT_PARTITION_SETTLE_MS,
} from "./retention/partition-maintainer.ts";
export type {
  DroppedPartition,
  KeptPartition,
  PartitionMaintainer,
  PartitionMaintainerOptions,
  PartitionMaintenanceReport,
  RunEventPartition,
} from "./retention/partition-maintainer.ts";
export {
  archiveHeaderLine,
  readRunEventArchive,
  RUN_EVENT_ARCHIVE_FORMAT,
  RUN_EVENT_ARCHIVE_FORMAT_VERSION,
} from "./retention/run-event-archive.ts";
export type { ArchiveContents, UnreadableArchivedRun } from "./retention/run-event-archive.ts";
export type { RunSnapshot } from "./compaction/snapshot.ts";
export { createLiveSession } from "./workflow/live-session.ts";
export type { LiveAdvance, LiveSession } from "./workflow/live-session.ts";
export { createRunCache } from "./sticky/run-cache.ts";
export type { RunCache, RunCacheOptions, RunCacheStats } from "./sticky/run-cache.ts";
export { createStickyDecider } from "./sticky/sticky-decider.ts";
export type {
  DecisionSource,
  StickyDecider,
  StickyDeciderOptions,
  StickyDeciderStats,
  StickyDecision,
} from "./sticky/sticky-decider.ts";
export { createStickyRouter } from "./sticky/sticky-router.ts";
export type { StickyClaim, StickyRouter } from "./sticky/sticky-router.ts";
export { createWorkerHeartbeats } from "./sticky/worker-heartbeats.ts";
export type {
  ReleasedWorkerClaims,
  WorkerHeartbeats,
  WorkerHeartbeatsOptions,
} from "./sticky/worker-heartbeats.ts";
export { createRateLimiter } from "./quota/token-bucket.ts";
export type { RateLimitDecision, RateLimiter, TokenBucketConfig } from "./quota/token-bucket.ts";
export { UNLIMITED_QUOTA, createQuotaStore } from "./quota/quota-store.ts";
export {
  MAX_RATE_LIMIT_BUCKET_LENGTH,
  createSharedRateLimiter,
  deferLeasedTask,
  quotaRateLimitRule,
  resolveRateLimitBucket,
  validateRateLimitRule,
} from "./quota/shared-rate-limiter.ts";
export type { SharedRateLimiter } from "./quota/shared-rate-limiter.ts";
export {
  MAX_START_KEY_LENGTH,
  createPendingStartFirer,
  readPendingStart,
  validateStartPolicies,
} from "./run/start-policies.ts";
export type {
  PendingRunOptions,
  PendingStartFirer,
  PendingStartFirerOptions,
  PendingStartReport,
  StartPolicies,
} from "./run/start-policies.ts";
export { SINGLETON_RUN_OPEN_SQLSTATE, findStartedRun, startRun } from "./run/start-run.ts";
export type {
  StartRunContext,
  StartRunExecutor,
  StartRunOutcome,
  StartRunRequest,
} from "./run/start-run.ts";
export type { NamespaceQuota, NamespaceUsage, QuotaStore } from "./quota/quota-store.ts";
export {
  createTracing,
  formatTraceparent,
  noopTracing,
  parseTraceparent,
} from "./observability/tracing.ts";
export type { ParsedTraceparent } from "./observability/tracing.ts";
export { METRICS_CONTENT_TYPE } from "./observability/metrics-registry.ts";
export { ENGINE_METRIC_NAMES, TASK_LATENCY_BUCKETS } from "./observability/engine-metrics.ts";
export {
  currentCorrelationId,
  resolveCorrelationId,
  silentLogger,
  withCorrelationId,
} from "./observability/logger.ts";
export { INVARIANT_NAMES, createInvariantChecker } from "./invariants/invariant-checker.ts";
export type {
  InvariantCheckOptions,
  InvariantChecker,
  InvariantName,
  InvariantReport,
  InvariantViolation,
} from "./invariants/invariant-checker.ts";
export { loadMigrations } from "./db/migrator.ts";
export { DEFAULT_PRIORITY, validatePriority } from "./run/priority.ts";
export {
  InvalidResetPointError,
  createRunReset,
  listResetPointsOnClient,
  resetPointCandidates,
  resetRunOnClient,
  resolveResetPoint,
} from "./reset/reset-run.ts";
export type {
  ResetKind,
  ResetPoint,
  ResetPointCandidate,
  ResetReceipt,
  ResetRunInput,
  RunReset,
  RunResetOptions,
} from "./reset/reset-run.ts";
export {
  BATCH_OPERATION_KINDS,
  BATCH_WORKFLOW_TYPE,
  BatchOperationNotFoundError,
  DEFAULT_BATCH_PAGE_SIZE,
  InvalidBatchOperationError,
  MAX_BATCH_TARGETS,
  createBatchOperationRunner,
  listBatchOperations,
  listBatchTargets,
  planBatchPages,
  readBatchOperation,
  startBatchOperationOnClient,
} from "./batch/batch-operations.ts";
export type {
  BatchOperation,
  BatchOperationKind,
  BatchOperationRunner,
  BatchOperationRunnerOptions,
  BatchProgress,
  BatchResetPoint,
  BatchSignal,
  BatchTarget,
  StartBatchInput,
} from "./batch/batch-operations.ts";
export { BATCH_PAGES_PER_RUN, createBatchOperationDefinitions } from "./batch/batch-workflow.ts";
export type { BatchOperationDefinitions, BatchWorkflowInput } from "./batch/batch-workflow.ts";
