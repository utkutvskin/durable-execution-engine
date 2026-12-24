import type { RecordedError } from "../event-store/events.ts";
import { deserializeError } from "./error-serialization.ts";
import {
  NonDeterminismError,
  StepScheduleToCloseTimeoutError,
  VersionMismatchError,
} from "./errors.ts";
import {
  ForbiddenApiError,
  waitForMacrotask,
  WorkflowActiveAfterQuiescenceError,
} from "./sandbox.ts";

/**
 * Normalizes anything a handler rejected with into an `Error`.
 */
export function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

/**
 * Rebuilds the `Error` a recorded `step_failed` or `child_failed` event stands for.
 */
export function reconstructError(error: RecordedError): Error {
  const reconstructed = deserializeError(error);
  return reconstructed.name === "StepScheduleToCloseTimeoutError"
    ? reviveScheduleToCloseTimeout(reconstructed)
    : reconstructed;
}

function reviveScheduleToCloseTimeout(error: Error): StepScheduleToCloseTimeoutError {
  const details: unknown = (error as Error & { readonly details?: unknown }).details;
  const timeoutMs =
    typeof details === "object" &&
    details !== null &&
    typeof (details as { readonly timeoutMs?: unknown }).timeoutMs === "number"
      ? (details as { readonly timeoutMs: number }).timeoutMs
      : Number.NaN;
  const revived = new StepScheduleToCloseTimeoutError(
    timeoutMs,
    error.cause === undefined ? undefined : { cause: error.cause },
  );
  revived.message = error.message;
  if (error.stack !== undefined) {
    revived.stack = error.stack;
  }
  return revived;
}

/**
 * Waits for a single Node.js macrotask boundary. Node performs a full
 * microtask checkpoint — draining not just the microtasks queued so far but
 * every microtask those in turn queue, to a fixed point — before running
 * the next macrotask, so one `setImmediate` tick is enough to let a promise
 * chain built entirely from already-settled promises run to wherever it
 * settles or stalls. A step or timer with no recorded result yet is served
 * a promise that is never resolved or rejected, so it schedules nothing:
 * there is no callback left behind for a later tick to leak.
 */
export function drainToQuiescence(): Promise<void> {
  return waitForMacrotask();
}

/**
 * Whether `error` means the decision itself cannot be trusted
 * (`NonDeterminismError`, `ForbiddenApiError`, `WorkflowActiveAfterQuiescenceError`,
 * `VersionMismatchError`) rather than the workflow failing.
 */
export function isIntegrityError(error: unknown): error is Error {
  return (
    error instanceof NonDeterminismError ||
    error instanceof ForbiddenApiError ||
    error instanceof WorkflowActiveAfterQuiescenceError ||
    error instanceof VersionMismatchError
  );
}

/**
 * A promise for a result the history does not have yet.
 */
export function neverSettles<TValue>(): Promise<TValue> {
  return new Promise<TValue>(() => undefined);
}
