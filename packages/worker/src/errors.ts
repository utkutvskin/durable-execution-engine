/**
 * The abort reason a task's signal carries when a heartbeat found that the
 * task's lease had expired or moved to another consumer.
 */
export class LeaseLostError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`lease for task ${taskId} was lost`);
    this.name = "LeaseLostError";
    this.taskId = taskId;
  }
}

/**
 * The abort reason a task's signal carries when a graceful shutdown ran out
 * of time and dropped the task.
 */
export class ShutdownTimeoutError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(`task ${taskId} was dropped because the shutdown timeout elapsed`);
    this.name = "ShutdownTimeoutError";
    this.taskId = taskId;
  }
}

/**
 * Reported to `WorkerOptions.onError` when a task handler is still running
 * after the lease it was started under ended: the lease was lost and the
 * handler did not settle within `abortGraceMs` of the abort, or a shutdown
 * dropped the task and the handler was still running when its lease
 * expired. Another delivery of the task may then run beside the handler.
 */
export class ZombieAttemptError extends Error {
  readonly taskId: string;

  constructor(taskId: string) {
    super(
      `handler of task ${taskId} is still running after its lease ended; another delivery of the task may run beside it`,
    );
    this.name = "ZombieAttemptError";
    this.taskId = taskId;
  }
}

/**
 * Thrown by a task handler to say that redelivering the task cannot help until
 * an operator acts, for example deploys a build that knows the workflow. The
 * worker quarantines the task at once with the message as the reason.
 */
export class ParkTaskError extends Error {
  constructor(reason: string, options?: { readonly cause?: unknown }) {
    super(reason, options);
    this.name = "ParkTaskError";
  }
}

/**
 * Thrown by a task handler that already handed its lease back to the queue,
 * for example after recording the task's concurrency key so the next
 * dequeue can wait for a slot. The worker neither acks nor nacks the task
 * and does not report the error.
 */
export class TaskReleasedError extends Error {
  readonly taskId: string;

  constructor(taskId: string, reason: string) {
    super(`task ${taskId} was handed back to the queue: ${reason}`);
    this.name = "TaskReleasedError";
    this.taskId = taskId;
  }
}
