import type { LeasedTask } from "@dee/core/internal";
import {
  LeaseLostError,
  ParkTaskError,
  ShutdownTimeoutError,
  TaskReleasedError,
  ZombieAttemptError,
} from "./errors.ts";
import { createLeaseBatcher } from "./lease-batcher.ts";
import { nackDelayFor } from "./worker.ts";
import type { WorkerConfig } from "./worker-config.ts";

/**
 * One task the worker is running.
 */
export interface RunningTask {
  readonly task: LeasedTask;
  readonly controller: AbortController;
  heartbeat: unknown;
  leaseConfirmedAt: number;
  finished: boolean;
  dropped: boolean;
  settled: boolean;
  settledByHandler: boolean;
  done: Promise<void>;
}

function unref(handle: unknown): void {
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref?: () => void }).unref?.();
  }
}

/**
 * The tasks a worker is running, from the lease to the ack or nack.
 */
export interface RunningTasks {
  readonly size: number;
  /** The tasks in flight, oldest first. */
  list(): RunningTask[];
  /** Whether `running` still occupies a slot. */
  holds(running: RunningTask): boolean;
  /** Runs the handler for a task leased at `requestedAt` and renews its lease. */
  launch(task: LeasedTask, requestedAt: number): RunningTask;
  /** Aborts a task that outlived the shutdown and hands it back to the queue. */
  drop(running: RunningTask): Promise<void>;
}

/**
 * Creates the `RunningTasks` of a worker. `onRelease` is called whenever a
 * task gives its slot back.
 */
export function createRunningTasks(config: WorkerConfig, onRelease: () => void): RunningTasks {
  const leases = createLeaseBatcher(config.queue, config.visibilityTimeoutMs);
  const inFlight = new Map<string, RunningTask>();

  function release(running: RunningTask): void {
    if (inFlight.get(running.task.id) !== running) {
      return;
    }
    inFlight.delete(running.task.id);
    onRelease();
  }

  function whenStillRunning(running: RunningTask, delayMs: number, action: () => void): void {
    const handle = config.timers.setTimeout(
      () => {
        if (!running.settled) {
          action();
        }
      },
      Math.max(0, delayMs),
    );
    unref(handle);
    void running.done.then(() => {
      config.timers.clearTimeout(handle);
    });
  }

  function stopHeartbeat(running: RunningTask): void {
    running.finished = true;
    if (running.heartbeat !== undefined) {
      config.timers.clearTimeout(running.heartbeat);
      running.heartbeat = undefined;
    }
  }

  async function beat(running: RunningTask): Promise<void> {
    running.heartbeat = undefined;
    const sentAt = config.clock.now().getTime();
    let leaseHeld: boolean;
    try {
      leaseHeld = await leases.extend({
        taskId: running.task.id,
        leaseToken: running.task.leaseToken,
      });
      if (leaseHeld) {
        running.leaseConfirmedAt = sentAt;
      }
    } catch (error) {
      config.onError(error);
      leaseHeld =
        config.clock.now().getTime() - running.leaseConfirmedAt < config.visibilityTimeoutMs;
    }
    if (running.finished) {
      return;
    }
    if (!leaseHeld) {
      running.finished = true;
      running.controller.abort(new LeaseLostError(running.task.id));
      whenStillRunning(running, config.abortGraceMs, () => {
        release(running);
        config.onError(new ZombieAttemptError(running.task.id));
      });
      return;
    }
    scheduleHeartbeat(running);
  }

  function scheduleHeartbeat(running: RunningTask): void {
    running.heartbeat = config.timers.setTimeout(() => {
      void beat(running);
    }, config.heartbeatIntervalMs);
  }

  async function settleFailure(running: RunningTask, error: unknown): Promise<void> {
    const { task } = running;
    if (error instanceof ParkTaskError) {
      await config.queue.quarantine(task.id, task.leaseToken, error.message);
      return;
    }
    const failures = task.attempts - task.reclaims;
    if (failures >= config.maxHandlerAttempts) {
      const message = error instanceof Error ? error.message : String(error);
      await config.queue.quarantine(
        task.id,
        task.leaseToken,
        `handler failed ${String(failures)} times: ${message}`,
      );
      return;
    }
    const delayMs =
      config.nackBackoff === undefined
        ? config.nackDelayMs
        : nackDelayFor(task.attempts, config.nackBackoff);
    await config.queue.nack(task.id, task.leaseToken, delayMs);
  }

  async function settle(
    running: RunningTask,
    failure: { readonly error: unknown } | undefined,
  ): Promise<void> {
    const failed = failure !== undefined;
    const leaseLost = running.controller.signal.aborted;
    stopHeartbeat(running);
    if (running.dropped || leaseLost || failure?.error instanceof TaskReleasedError) {
      return;
    }
    try {
      if (failure !== undefined) {
        await settleFailure(running, failure.error);
      } else if (!running.settledByHandler) {
        await leases.ack({ taskId: running.task.id, leaseToken: running.task.leaseToken });
      }
    } catch (error) {
      config.onError(error);
      return;
    }
    try {
      config.onTaskSettled?.({
        task: running.task,
        outcome: failed ? "failed" : "completed",
        latencySeconds: (config.clock.now().getTime() - running.task.visibleAt.getTime()) / 1000,
      });
    } catch (error) {
      config.onError(error);
    }
  }

  async function execute(running: RunningTask): Promise<void> {
    let failure: { readonly error: unknown } | undefined;
    try {
      await config.handler(running.task, {
        signal: running.controller.signal,
        markSettled: () => {
          running.settledByHandler = true;
        },
      });
    } catch (error) {
      failure = { error };
      if (!(error instanceof TaskReleasedError)) {
        config.onError(error);
      }
    }
    running.settled = true;
    await settle(running, failure);
    release(running);
  }

  function launch(task: LeasedTask, requestedAt: number): RunningTask {
    const running: RunningTask = {
      task,
      controller: new AbortController(),
      heartbeat: undefined,
      leaseConfirmedAt: requestedAt,
      finished: false,
      dropped: false,
      settled: false,
      settledByHandler: false,
      done: Promise.resolve(),
    };
    inFlight.set(task.id, running);
    scheduleHeartbeat(running);
    running.done = execute(running);
    return running;
  }

  async function settledWithin(work: Promise<void>, graceMs: number): Promise<boolean> {
    let deadline: unknown;
    const elapsed = new Promise<false>((resolve) => {
      deadline = config.timers.setTimeout(() => {
        resolve(false);
      }, graceMs);
    });
    const settled = await Promise.race([work.then(() => true as const), elapsed]);
    config.timers.clearTimeout(deadline);
    return settled;
  }

  async function drop(running: RunningTask): Promise<void> {
    running.dropped = true;
    stopHeartbeat(running);
    running.controller.abort(new ShutdownTimeoutError(running.task.id));
    if (await settledWithin(running.done, config.abortGraceMs)) {
      try {
        await config.queue.nack(running.task.id, running.task.leaseToken);
      } catch (error) {
        config.onError(error);
      }
    } else {
      const leaseEndsAt = running.leaseConfirmedAt + config.visibilityTimeoutMs;
      whenStillRunning(running, leaseEndsAt - config.clock.now().getTime(), () => {
        config.onError(new ZombieAttemptError(running.task.id));
      });
    }
    release(running);
  }

  return {
    get size(): number {
      return inFlight.size;
    },
    list: () => [...inFlight.values()],
    holds: (running) => inFlight.has(running.task.id),
    launch,
    drop,
  };
}
