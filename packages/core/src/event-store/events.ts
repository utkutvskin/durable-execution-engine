import { z } from "zod";

/**
 * The error a failure event keeps: its type (`name`), `message`, the
 * serializable `details` the error carried and its `cause` chain.
 */
export interface RecordedError {
  readonly name: string;
  readonly message: string;
  readonly details?: unknown;
  readonly cause?: RecordedError | undefined;
}

/**
 * Schema of `RecordedError`, shared by every event that records a failure.
 */
export const recordedErrorSchema: z.ZodType<RecordedError> = z.lazy(() =>
  z.object({
    name: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
    cause: recordedErrorSchema.optional(),
  }),
);

/**
 * A workflow run started with the given input. Always the first event in a
 * run's history.
 */
export const runStartedEventSchema = z.object({
  type: z.literal("run_started"),
  workflowType: z.string().min(1),
  input: z.unknown(),
  searchAttributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  memo: z.unknown().optional(),
});

/**
 * The run reached its `COMPLETED` state with the given result.
 */
export const runCompletedEventSchema = z.object({
  type: z.literal("run_completed"),
  result: z.unknown(),
});

/**
 * The run reached its `FAILED` state with the given error.
 */
export const runFailedEventSchema = z.object({
  type: z.literal("run_failed"),
  error: recordedErrorSchema,
});

/**
 * The run reached its `TIMED_OUT` state because it exceeded its allowed
 * duration. `kind` says which limit fired: `run` for the single run's
 * timeout, `execution` for the deadline of the whole continue-as-new chain.
 */
export const runTimedOutEventSchema = z.object({
  type: z.literal("run_timed_out"),
  kind: z.enum(["run", "execution"]).optional(),
});

/**
 * The run reached its `CANCELLED` state after a cooperative cancellation
 * request.
 */
export const runCancelledEventSchema = z.object({
  type: z.literal("run_cancelled"),
  reason: z.string().optional(),
});

/**
 * A graceful cancellation was requested. The run is not closed yet: its
 * workflow sees `CancelledError` at its next wait, the registered
 * compensations run, and only then does `run_cancelled` close the run.
 */
export const cancelRequestedEventSchema = z.object({
  type: z.literal("cancel_requested"),
  reason: z.string().optional(),
});

/**
 * The run reached its `TERMINATED` state after a forced termination that
 * did not wait for the workflow to react.
 */
export const runTerminatedEventSchema = z.object({
  type: z.literal("run_terminated"),
  reason: z.string().optional(),
});

/**
 * The run closed by handing over to a new run of the same workflow type that
 * starts with `input`. The new run joins the same chain (`first_run_id`).
 * `signals` are the signals this run received but never consumed, in the
 * order it received them: the new run receives them again right after its
 * `run_started` event.
 */
export const runContinuedAsNewEventSchema = z.object({
  type: z.literal("run_continued_as_new"),
  input: z.unknown(),
  signals: z
    .array(
      z.object({
        signalName: z.string().min(1),
        payload: z.unknown(),
        signalId: z.string().min(1).optional(),
      }),
    )
    .optional(),
});

/**
 * A step was scheduled for execution with the given input.
 */
export const stepScheduledEventSchema = z.object({
  type: z.literal("step_scheduled"),
  stepId: z.string().min(1),
  stepType: z.string().min(1),
  input: z.unknown(),
});

/**
 * A compensation registered with `ctx.onCancel()` threw while the cancelled
 * run unwound. `index` is its position in registration order; the other
 * compensations still ran.
 */
export const compensationFailedEventSchema = z.object({
  type: z.literal("compensation_failed"),
  index: z.number().int().nonnegative(),
  error: recordedErrorSchema,
});

/**
 * A previously scheduled step finished successfully with the given result.
 */
export const stepCompletedEventSchema = z.object({
  type: z.literal("step_completed"),
  stepId: z.string().min(1),
  result: z.unknown(),
});

/**
 * A previously scheduled step finished with the given error. `exhausted` is
 * true when the step ran out of retry attempts: the workflow then sees a
 * `StepFailedError` carrying this error as its cause.
 */
export const stepFailedEventSchema = z.object({
  type: z.literal("step_failed"),
  stepId: z.string().min(1),
  error: recordedErrorSchema,
  exhausted: z.boolean().optional(),
});

/**
 * One attempt of a step failed. `attempt` counts from 1 across the step's
 * whole life. `retryAt` (an ISO-8601 string) is when the next attempt is due,
 * or `null` when the failure ended the retrying.
 */
export const stepAttemptFailedEventSchema = z.object({
  type: z.literal("step_attempt_failed"),
  stepId: z.string().min(1),
  attempt: z.number().int().positive(),
  error: recordedErrorSchema,
  retryAt: z.string().min(1).nullable(),
});

/**
 * A durable timer was started, due to fire at `fireAt` (an ISO-8601 string).
 * `durationMs` is the duration the workflow asked for; histories written
 * before it was recorded do not hold it.
 */
export const timerStartedEventSchema = z.object({
  type: z.literal("timer_started"),
  timerId: z.string().min(1),
  fireAt: z.string().min(1),
  durationMs: z.number().optional(),
});

/**
 * A previously started timer fired.
 */
export const timerFiredEventSchema = z.object({
  type: z.literal("timer_fired"),
  timerId: z.string().min(1),
});

/**
 * An external signal named `signalName` was delivered to the run with the
 * given payload. It stays in the history until a `ctx.waitForSignal()` call
 * consumes it, so a signal that arrives before the wait is not lost.
 * `signalId` is the deduplication id the sender gave, if any: a second
 * signal with the same id is not recorded again anywhere in the run's chain.
 */
export const signalReceivedEventSchema = z.object({
  type: z.literal("signal_received"),
  signalName: z.string().min(1),
  payload: z.unknown(),
  signalId: z.string().min(1).optional(),
});

/**
 * What happens to a child workflow when its parent closes: `cancel` asks it
 * to cancel gracefully, `terminate` closes it at once and `abandon` leaves it
 * running on its own.
 */
export const parentClosePolicySchema = z.enum([
  "cancel",
  "terminate",
  "abandon",
]) satisfies z.ZodType<ParentClosePolicy>;

/**
 * The close policy of a child workflow.
 */
export type ParentClosePolicy = "cancel" | "terminate" | "abandon";

/**
 * A child workflow was started by the run. `childId` is assigned from call
 * order within the parent, like step and timer ids.
 */
export const childStartedEventSchema = z.object({
  type: z.literal("child_started"),
  childId: z.string().min(1),
  workflowType: z.string().min(1),
  input: z.unknown(),
  parentClosePolicy: parentClosePolicySchema,
  runTimeoutMs: z.number().positive().optional(),
  executionTimeoutMs: z.number().positive().optional(),
});

/**
 * A child workflow completed with the given result.
 */
export const childCompletedEventSchema = z.object({
  type: z.literal("child_completed"),
  childId: z.string().min(1),
  result: z.unknown(),
});

/**
 * A child workflow closed without completing: it failed, timed out, was
 * cancelled or was terminated.
 */
export const childFailedEventSchema = z.object({
  type: z.literal("child_failed"),
  childId: z.string().min(1),
  error: recordedErrorSchema,
});

/**
 * A `ctx.patched()` or `ctx.deprecatePatch()` call reached the frontier of
 * the run for the first time, so the run took the new code path for
 * `patchId` from here on. `buildId` names the worker build that decided it.
 */
export const patchRecordedEventSchema = z.object({
  type: z.literal("patch_recorded"),
  patchId: z.string().min(1),
  buildId: z.string().min(1).optional(),
});

/**
 * A `ctx.now()` call reached the frontier of the run for the first time and
 * was answered with `time`, the time of the event that triggered the
 * decision. Replays answer the nth call from the nth of these events.
 */
export const timeRecordedEventSchema = z.object({
  type: z.literal("time_recorded"),
  time: z.iso.datetime(),
});

/**
 * An update named `updateName` passed its validator and was accepted into
 * the run with `argument`. Replay hands it to the update handler at exactly
 * this position in the history. `updateId` names it to the caller waiting
 * for its result.
 */
export const updateAcceptedEventSchema = z.object({
  type: z.literal("update_accepted"),
  updateId: z.string().min(1),
  updateName: z.string().min(1),
  argument: z.unknown(),
});

/**
 * The handler of the accepted update `updateId` finished: with `result`, or
 * with `error` when it threw.
 */
export const updateCompletedEventSchema = z.object({
  type: z.literal("update_completed"),
  updateId: z.string().min(1),
  result: z.unknown(),
  error: recordedErrorSchema.optional(),
});

/**
 * A `ctx.waitForEvent()` call reached the frontier of the run: the run waits
 * for the external event `eventName` sent with the correlation key `key`.
 * `expiresAt` (an ISO-8601 string) is when its timeout fires, if it has one;
 * an event sent after it is no longer delivered to this wait.
 */
export const eventWaitStartedEventSchema = z.object({
  type: z.literal("event_wait_started"),
  waitId: z.string().min(1),
  eventName: z.string().min(1),
  key: z.string(),
  expiresAt: z.string().min(1).optional(),
});

/**
 * The external event `eventId` was delivered to the wait `waitId` with its
 * payload. The wait resolves with `payload`.
 */
export const eventReceivedEventSchema = z.object({
  type: z.literal("event_received"),
  waitId: z.string().min(1),
  eventId: z.string().min(1),
  eventName: z.string().min(1),
  key: z.string(),
  payload: z.unknown(),
});

/**
 * A `ctx.upsertSearchAttributes()` call reached the frontier of the run:
 * each value in `searchAttributes` replaced the run's attribute of that
 * name, and a `null` removed it. Replays match the nth call against the nth
 * of these events.
 */
export const searchAttributesUpsertedEventSchema = z.object({
  type: z.literal("search_attributes_upserted"),
  searchAttributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});

/**
 * Every event kind that can be appended to a run's event log, discriminated
 * on `type`. This is the closed set `EventStore.append` validates against:
 * a payload that does not match one of these shapes is rejected before it
 * reaches postgres.
 */
export const workflowEventSchema = z.discriminatedUnion("type", [
  runStartedEventSchema,
  runCompletedEventSchema,
  runFailedEventSchema,
  runTimedOutEventSchema,
  runCancelledEventSchema,
  runTerminatedEventSchema,
  cancelRequestedEventSchema,
  runContinuedAsNewEventSchema,
  stepScheduledEventSchema,
  stepCompletedEventSchema,
  stepFailedEventSchema,
  stepAttemptFailedEventSchema,
  timerStartedEventSchema,
  timerFiredEventSchema,
  signalReceivedEventSchema,
  childStartedEventSchema,
  childCompletedEventSchema,
  childFailedEventSchema,
  patchRecordedEventSchema,
  timeRecordedEventSchema,
  compensationFailedEventSchema,
  updateAcceptedEventSchema,
  updateCompletedEventSchema,
  eventWaitStartedEventSchema,
  eventReceivedEventSchema,
  searchAttributesUpsertedEventSchema,
]);

/**
 * A single validated event, as accepted by `EventStore.append` and returned
 * (inside a `StoredEvent`) by `EventStore.read`.
 */
export type WorkflowEvent = z.infer<typeof workflowEventSchema>;
