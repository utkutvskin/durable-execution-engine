/**
 * The error a workflow, or an update handler, ended with, as the engine
 * recorded it.
 */
export interface RecordedFailure {
  readonly name: string;
  readonly message: string;
}

/**
 * Raised by `RunHandle.result()` when the run closed without a result:
 * `status` is `FAILED`, `CANCELLED`, `TERMINATED` or `TIMED_OUT`, and
 * `failure` is the recorded error when there is one. `runId` names the run
 * that closed, the last of the chain when the run continued as new.
 */
export class RunNotCompletedError extends Error {
  readonly runId: string;
  readonly status: string;
  readonly failure: RecordedFailure | undefined;

  constructor(runId: string, status: string, failure?: RecordedFailure) {
    super(
      `run ${runId} ended ${status}${failure === undefined ? "" : `: ${failure.name}: ${failure.message}`}`,
    );
    this.name = "RunNotCompletedError";
    this.runId = runId;
    this.status = status;
    this.failure = failure;
  }
}

/**
 * Raised by `RunHandle.update()` when the update was accepted and did not
 * produce a result: its handler threw, or the run closed before the handler
 * finished (`failure.name` is then `RunClosedError`).
 */
export class UpdateFailedError extends Error {
  readonly updateName: string;
  readonly updateId: string;
  readonly failure: RecordedFailure;

  constructor(updateName: string, updateId: string, failure: RecordedFailure) {
    super(`update "${updateName}" failed: ${failure.name}: ${failure.message}`);
    this.name = "UpdateFailedError";
    this.updateName = updateName;
    this.updateId = updateId;
    this.failure = failure;
  }
}

/**
 * Raised when `timeoutMs` of `RunHandle.result()` or `RunHandle.update()`
 * passed first. Neither the run nor the update is affected: wait again with
 * another `result()`, or repeat the update with the same `updateId`.
 */
export class WaitTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(what: string, timeoutMs: number) {
    super(`${what} did not finish within ${String(timeoutMs)} ms`);
    this.name = "WaitTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}
