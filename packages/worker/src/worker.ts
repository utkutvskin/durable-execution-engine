import type { LeasedTask, TaskQueue, TaskType } from "@dee/core/internal";
import type { WorkerIdentity } from "./identity.ts";
import {
  LeaseLostError,
  ParkTaskError,
  ShutdownTimeoutError,
  TaskReleasedError,
  ZombieAttemptError,
} from "./errors.ts";
import { createLeaseBatcher } from "./lease-batcher.ts";
import { systemTimers, type Timers } from "./timers.ts";

/**
 * What a task handler receives besides the task. `signal` aborts when the
 * task's lease is lost or a graceful shutdown drops the task; `signal.reason`
 * is then a `LeaseLostError` or a `ShutdownTimeoutError`.
 */
export interface TaskContext {
  readonly signal: AbortSignal;
  /**
   * Tells the worker that the handler has settled the task itself, for
   * example by acknowledging it in the transaction that recorded its
   * result. When the handler then resolves, the worker sends no ack of its
   * own and still reports the task as completed to `onTaskSettled`. A
   * handler that throws is nacked as usual. The worker always supplies it;
   * a caller that runs a handler outside a worker may leave it out.
   */
  readonly markSettled?: () => void;
}

/**
 * Runs one leased task. Resolving acks the task, throwing nacks it so it is
 * delivered again.
 */
export type TaskHandler = (task: LeasedTask, context: TaskContext) => Promise<void>;

/**
 * Exponential redelivery delay of a failed task: `initialMs` after the first
 * delivery, doubled for each further one, never above `maxMs`.
 */
export interface NackBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
}

/**
 * The delay before a task that failed on its `attempts`th delivery is
 * delivered again.
 */
export function nackDelayFor(attempts: number, backoff: NackBackoff): number {
  const doublings = Math.min(Math.max(attempts - 1, 0), 30);
  return Math.min(backoff.maxMs, backoff.initialMs * 2 ** doublings);
}

/**
 * Configuration for `createWorker`.
 *
 * - `concurrency`: how many tasks run at once (default 1).
 * - `pollIntervalMs`: the wait after the first empty poll (default 1000);
 *   each further empty poll doubles it up to `maxPollIntervalMs` (default
 *   ten times `pollIntervalMs`), and a poll that finds work resets it.
 * - `visibilityTimeoutMs`: the lease length requested on dequeue and on
 *   every heartbeat (default 30000).
 * - `heartbeatIntervalMs`: how often a running task's lease is renewed
 *   (default a third of `visibilityTimeoutMs`); must be shorter than the
 *   visibility timeout.
 * - `shutdownTimeoutMs`: how long `stop` waits for running tasks before
 *   dropping them (default 30000). A dropped task's signal is aborted first;
 *   the worker then waits up to `abortGraceMs` (default 1000) for its handler
 *   to settle. A handler that settled is nacked with no delay. A handler
 *   that is still running is not nacked: its lease is left to expire, so the
 *   task is delivered again only once the lease the handler still holds has
 *   run out, and a result the handler reports before then still counts.
 * - A heartbeat that cannot reach the queue for a whole `visibilityTimeoutMs`
 *   aborts the task's signal with a `LeaseLostError`, because the lease has
 *   expired by then whether the queue says so or not. That timeout counts
 *   from when the poll or the heartbeat that last confirmed the lease was
 *   sent, never from its answer: the queue set the lease's end by its own
 *   time when it got the request, so a slow answer cannot make the worker
 *   believe in a lease longer than the one the queue granted.
 * - A handler that outlives its lease is a zombie attempt and is reported to
 *   `onError` as a `ZombieAttemptError` carrying the task id: after a lost
 *   lease, when the handler has not settled `abortGraceMs` after the abort
 *   (its slot is then freed for new tasks); after a shutdown dropped it,
 *   when the handler is still running at the moment its lease expires.
 * - `nackDelayMs`: the redelivery delay of a task whose handler threw
 *   (default 0). `nackBackoff` replaces it with a delay that doubles with
 *   `task.attempts`.
 * - `maxHandlerAttempts`: a task whose handler threw on this many deliveries
 *   is quarantined instead of nacked (default 10). A handler that throws a
 *   `ParkTaskError` quarantines its task at once.
 * - `pollBudget`: asked before each poll how many of the `free` slots to
 *   fill. Resolving `0` skips the poll and waits like an empty poll; a failing
 *   budget is reported to `onError` and the poll uses all free slots. See
 *   `createDepthBackpressure`.
 * - `onTaskSettled`: called after each task is acked or nacked with its
 *   outcome and the seconds from the task becoming visible to settling, as
 *   measured by `clock` (default the system clock). A throwing callback is
 *   reported to `onError`.
 * - `identity`: stamped on every leased task, so a reclaimed lease names
 *   the worker that lost it.
 * - `stickyRouting`: with an `identity`, the poll skips workflow tasks of
 *   runs that another worker holds a live sticky claim on (default false).
 * - `taskTypes`: the task types this worker takes (default both). Two
 *   workers on one queue with disjoint types are two separate pools.
 * - `onError`: receives errors the worker survives, such as a failed poll.
 */
export interface WorkerOptions {
  readonly queue: TaskQueue;
  readonly queueName: string;
  readonly handler: TaskHandler;
  readonly concurrency?: number;
  readonly pollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
  readonly visibilityTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly abortGraceMs?: number;
  readonly nackDelayMs?: number;
  readonly nackBackoff?: NackBackoff;
  readonly maxHandlerAttempts?: number;
  readonly timers?: Timers;
  readonly identity?: WorkerIdentity;
  readonly stickyRouting?: boolean;
  readonly taskTypes?: readonly TaskType[];
  readonly pollBudget?: (free: number) => Promise<number>;
  readonly onTaskSettled?: (settled: SettledTask) => void;
  readonly clock?: { now(): Date };
  readonly onError?: (error: unknown) => void;
}

/**
 * What `WorkerOptions.onTaskSettled` receives.
 */
export interface SettledTask {
  readonly task: LeasedTask;
  readonly outcome: "completed" | "failed";
  readonly latencySeconds: number;
}

/**
 * What `Worker.stop` reports: `completed` tasks finished within the
 * shutdown timeout, `dropped` tasks were still running when it elapsed.
 */
export interface StopResult {
  readonly completed: number;
  readonly dropped: number;
}

/**
 * A polling task consumer.
 */
export interface Worker {
  /** Starts the poll loop. A worker can be started once. */
  start(): void;

  /**
   * Takes no new tasks, waits for the running ones up to `shutdownTimeoutMs`,
   * then aborts whatever is left and nacks each dropped task whose handler
   * settled within `abortGraceMs`; the lease of a handler still running is
   * left to expire. Calling it again returns the same result.
   */
  stop(): Promise<StopResult>;

  /**
   * Polls now instead of waiting out the current empty-poll backoff, and
   * resets that backoff. A call during a poll makes the next wait end at
   * once, so a wake-up that raced a poll is not lost. Does nothing unless
   * the worker is running.
   */
  wake(): void;

  /**
   * Polls the queue once, whether or not the worker was started: dequeues
   * up to its free slots, runs what it got, and resolves with the number of
   * tasks once each of them settled. A dequeue of the poll loop in progress
   * finishes first, so the two never lease past `concurrency`. Resolves with
   * 0 once the worker is stopping. Tests drive a worker with it instead of
   * waiting for the poll loop.
   */
  pollOnce(): Promise<number>;

  /** The number of tasks currently running. */
  readonly activeCount: number;
}

interface LeasedBatch {
  readonly tasks: LeasedTask[];
  readonly requestedAt: number;
}

interface RunningTask {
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

interface ResolvedOptions {
  readonly queue: TaskQueue;
  readonly queueName: string;
  readonly handler: TaskHandler;
  readonly concurrency: number;
  readonly pollIntervalMs: number;
  readonly maxPollIntervalMs: number;
  readonly visibilityTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly shutdownTimeoutMs: number;
  readonly abortGraceMs: number;
  readonly nackDelayMs: number;
  readonly nackBackoff: NackBackoff | undefined;
  readonly maxHandlerAttempts: number;
  readonly timers: Timers;
  readonly identity: WorkerIdentity | undefined;
  readonly stickyRouting: boolean;
  readonly taskTypes: readonly TaskType[] | undefined;
  readonly pollBudget: ((free: number) => Promise<number>) | undefined;
  readonly onTaskSettled: ((settled: SettledTask) => void) | undefined;
  readonly clock: { now(): Date };
  readonly onError: (error: unknown) => void;
}

function unref(handle: unknown): void {
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref?: () => void }).unref?.();
  }
}

function requirePositiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function requireNonNegativeInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
  return value;
}

function resolveOptions(options: WorkerOptions): ResolvedOptions {
  const pollIntervalMs = requirePositiveInteger("pollIntervalMs", options.pollIntervalMs ?? 1000);
  const visibilityTimeoutMs = requirePositiveInteger(
    "visibilityTimeoutMs",
    options.visibilityTimeoutMs ?? 30_000,
  );
  const heartbeatIntervalMs = requirePositiveInteger(
    "heartbeatIntervalMs",
    options.heartbeatIntervalMs ?? Math.max(1, Math.floor(visibilityTimeoutMs / 3)),
  );
  if (heartbeatIntervalMs >= visibilityTimeoutMs) {
    throw new RangeError(
      `heartbeatIntervalMs (${String(heartbeatIntervalMs)}) must be shorter than visibilityTimeoutMs (${String(visibilityTimeoutMs)})`,
    );
  }
  const maxPollIntervalMs = requirePositiveInteger(
    "maxPollIntervalMs",
    options.maxPollIntervalMs ?? pollIntervalMs * 10,
  );
  if (maxPollIntervalMs < pollIntervalMs) {
    throw new RangeError("maxPollIntervalMs must not be shorter than pollIntervalMs");
  }
  return {
    queue: options.queue,
    queueName: options.queueName,
    handler: options.handler,
    concurrency: requirePositiveInteger("concurrency", options.concurrency ?? 1),
    pollIntervalMs,
    maxPollIntervalMs,
    visibilityTimeoutMs,
    heartbeatIntervalMs,
    shutdownTimeoutMs: requirePositiveInteger(
      "shutdownTimeoutMs",
      options.shutdownTimeoutMs ?? 30_000,
    ),
    abortGraceMs: requireNonNegativeInteger("abortGraceMs", options.abortGraceMs ?? 1000),
    nackDelayMs: requireNonNegativeInteger("nackDelayMs", options.nackDelayMs ?? 0),
    nackBackoff:
      options.nackBackoff === undefined
        ? undefined
        : {
            initialMs: requirePositiveInteger(
              "nackBackoff.initialMs",
              options.nackBackoff.initialMs,
            ),
            maxMs: requirePositiveInteger("nackBackoff.maxMs", options.nackBackoff.maxMs),
          },
    maxHandlerAttempts: requirePositiveInteger(
      "maxHandlerAttempts",
      options.maxHandlerAttempts ?? 10,
    ),
    timers: options.timers ?? systemTimers,
    identity: options.identity,
    stickyRouting: options.stickyRouting ?? false,
    taskTypes: options.taskTypes,
    pollBudget: options.pollBudget,
    onTaskSettled: options.onTaskSettled,
    clock: options.clock ?? { now: () => new Date() },
    onError:
      options.onError ??
      ((): void => {
        return;
      }),
  };
}

/**
 * Creates a `Worker` that polls `options.queueName`, runs up to
 * `concurrency` tasks at once through `options.handler`, and renews each
 * running task's lease every `heartbeatIntervalMs` so a long task is not
 * handed to another consumer while it is still alive.
 *
 * When a heartbeat finds the lease gone, the task's signal is aborted and
 * the worker neither acks nor nacks it. An empty queue is polled with
 * exponential backoff. The acks and the heartbeats of tasks that finish or
 * beat in the same turn of the event loop go to the queue as one batch each
 * (see `createLeaseBatcher`).
 */
export function createWorker(options: WorkerOptions): Worker {
  const config = resolveOptions(options);
  const leases = createLeaseBatcher(config.queue, config.visibilityTimeoutMs);
  const inFlight = new Map<string, RunningTask>();
  let state: "idle" | "running" | "stopping" | "stopped" = "idle";
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let nudged = false;
  let pollDelay = config.pollIntervalMs;
  let stopping: Promise<StopResult> | undefined;
  let dequeuing: Promise<unknown> = Promise.resolve();

  function isRunning(): boolean {
    return state === "running";
  }

  function waitForWake(delayMs?: number): Promise<void> {
    if (nudged && delayMs !== undefined) {
      nudged = false;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let handle: unknown;
      const done = (): void => {
        if (handle !== undefined) {
          config.timers.clearTimeout(handle);
        }
        wake = undefined;
        resolve();
      };
      wake = done;
      if (delayMs !== undefined) {
        handle = config.timers.setTimeout(done, delayMs);
      }
    });
  }

  function release(running: RunningTask): void {
    if (inFlight.get(running.task.id) !== running) {
      return;
    }
    inFlight.delete(running.task.id);
    wake?.();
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
    if (task.attempts >= config.maxHandlerAttempts) {
      const message = error instanceof Error ? error.message : String(error);
      await config.queue.quarantine(
        task.id,
        task.leaseToken,
        `handler failed ${String(task.attempts)} times: ${message}`,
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

  async function releaseUnstarted(tasks: readonly LeasedTask[]): Promise<void> {
    for (const task of tasks) {
      try {
        await config.queue.nack(task.id, task.leaseToken);
      } catch (error) {
        config.onError(error);
      }
    }
  }

  async function resolveBudget(free: number): Promise<number> {
    if (config.pollBudget === undefined) {
      return free;
    }
    try {
      const budget = await config.pollBudget(free);
      return Math.max(0, Math.min(free, Math.floor(budget)));
    } catch (error) {
      config.onError(error);
      return free;
    }
  }

  async function dequeueBatch(free: number): Promise<LeasedBatch> {
    const none: LeasedBatch = { tasks: [], requestedAt: 0 };
    try {
      const budget = await resolveBudget(free);
      if (budget <= 0) {
        return none;
      }
      const requestedAt = config.clock.now().getTime();
      const tasks = await config.queue.dequeue({
        queueName: config.queueName,
        visibilityTimeoutMs: config.visibilityTimeoutMs,
        limit: budget,
        ...(config.taskTypes === undefined ? {} : { taskTypes: config.taskTypes }),
        ...(config.identity === undefined
          ? {}
          : { workerId: config.identity.id, workerVersion: config.identity.version }),
        ...(config.identity !== undefined && config.stickyRouting
          ? { stickyFor: config.identity.id }
          : {}),
      });
      return { tasks, requestedAt };
    } catch (error) {
      config.onError(error);
      return none;
    }
  }

  function dequeueFree(): Promise<LeasedBatch> {
    const next = dequeuing.then(() => dequeueBatch(config.concurrency - inFlight.size));
    dequeuing = next;
    return next;
  }

  function isClosing(): boolean {
    return state === "stopping" || state === "stopped";
  }

  async function pollLoop(): Promise<void> {
    while (isRunning()) {
      const free = config.concurrency - inFlight.size;
      if (free <= 0) {
        await waitForWake();
        continue;
      }
      const { tasks, requestedAt } = await dequeueFree();
      if (!isRunning()) {
        await releaseUnstarted(tasks);
        return;
      }
      if (tasks.length > 0) {
        pollDelay = config.pollIntervalMs;
        tasks.forEach((task) => {
          launch(task, requestedAt);
        });
        continue;
      }
      const waited = pollDelay;
      pollDelay = Math.min(pollDelay * 2, config.maxPollIntervalMs);
      await waitForWake(waited);
    }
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

  async function shutDown(): Promise<StopResult> {
    state = "stopping";
    wake?.();
    await loop;
    const running = [...inFlight.values()];
    let deadline: unknown;
    const timeout = new Promise<"timeout">((resolve) => {
      deadline = config.timers.setTimeout(() => {
        resolve("timeout");
      }, config.shutdownTimeoutMs);
    });
    const finished = Promise.all(running.map((entry) => entry.done)).then(
      () => "finished" as const,
    );
    const outcome = await Promise.race([finished, timeout]);
    config.timers.clearTimeout(deadline);
    let dropped = 0;
    if (outcome === "timeout") {
      const stragglers = running.filter((entry) => inFlight.has(entry.task.id));
      dropped = stragglers.length;
      await Promise.all(stragglers.map(drop));
    }
    state = "stopped";
    return { completed: running.length - dropped, dropped };
  }

  return {
    start(): void {
      if (state !== "idle") {
        throw new Error("worker was already started");
      }
      state = "running";
      loop = pollLoop();
    },

    stop(): Promise<StopResult> {
      stopping ??= shutDown();
      return stopping;
    },

    wake(): void {
      if (!isRunning()) {
        return;
      }
      pollDelay = config.pollIntervalMs;
      if (wake === undefined) {
        nudged = true;
        return;
      }
      wake();
    },

    async pollOnce(): Promise<number> {
      if (isClosing()) {
        return 0;
      }
      const { tasks, requestedAt } = await dequeueFree();
      if (isClosing()) {
        await releaseUnstarted(tasks);
        return 0;
      }
      const launched = tasks.map((task) => launch(task, requestedAt));
      await Promise.all(launched.map((running) => running.done));
      return launched.length;
    },

    get activeCount(): number {
      return inFlight.size;
    },
  };
}
