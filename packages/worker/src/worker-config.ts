import type { TaskQueue, TaskType } from "@dee/core/internal";
import type { WorkerIdentity } from "./identity.ts";
import { systemTimers, type Timers } from "./timers.ts";
import type { TaskHandler, NackBackoff, WorkerOptions, SettledTask } from "./worker.ts";

/**
 * The options of `createWorker` with every default filled in.
 */
export interface WorkerConfig {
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

/**
 * Fills in the defaults of `options` and checks them; throws a `RangeError`
 * for a value out of range.
 */
export function resolveOptions(options: WorkerOptions): WorkerConfig {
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
