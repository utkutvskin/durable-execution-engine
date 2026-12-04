import type {
  Janitor,
  RecoverStalledRunsOptions,
  RecoverWaitingRunsOptions,
  SweepReport,
} from "@dee/core";
import { systemTimers, type Timers } from "./timers.ts";

/**
 * How many janitor sweeps pass between two heals of waiting runs when
 * nothing else is configured.
 */
export const DEFAULT_WAITING_RUN_SWEEP_EVERY = 60;

/**
 * The slow part of the janitor loop: every `everySweeps`-th sweep also heals
 * waiting runs (see `Janitor.recoverWaitingRuns`).
 */
export interface WaitingRunSweepOptions extends RecoverWaitingRunsOptions {
  readonly everySweeps: number;
}

/**
 * Configuration for `startJanitorLoop`. `stalledRuns`, when given, makes
 * every sweep also recover stalled runs, and `waitingRuns` makes every
 * `everySweeps`-th sweep heal waiting runs. `onSweep` receives each report
 * and `onError` the errors a sweep survives.
 */
export interface JanitorLoopOptions {
  readonly janitor: Janitor;
  readonly intervalMs: number;
  readonly stalledRuns?: RecoverStalledRunsOptions;
  readonly waitingRuns?: WaitingRunSweepOptions;
  readonly timers?: Timers;
  readonly onSweep?: (report: SweepReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running janitor schedule.
 */
export interface JanitorLoop {
  /** Cancels the next sweep and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Runs `janitor.sweep` every `intervalMs`, one sweep at a time: the next one
 * is scheduled only after the previous one finished. A failing sweep is
 * reported to `onError` and does not end the loop.
 */
export function startJanitorLoop(options: JanitorLoopOptions): JanitorLoop {
  if (!Number.isInteger(options.intervalMs) || options.intervalMs <= 0) {
    throw new RangeError(
      `intervalMs must be a positive integer, got ${String(options.intervalMs)}`,
    );
  }
  const everySweeps = options.waitingRuns?.everySweeps;
  if (everySweeps !== undefined && (!Number.isInteger(everySweeps) || everySweeps <= 0)) {
    throw new RangeError(
      `waitingRuns.everySweeps must be a positive integer, got ${String(everySweeps)}`,
    );
  }
  const timers = options.timers ?? systemTimers;
  let sweeps = 0;
  let handle: unknown;
  let current: Promise<void> = Promise.resolve();
  let stopped = false;

  async function runSweep(): Promise<void> {
    handle = undefined;
    try {
      sweeps += 1;
      const waitingRuns =
        options.waitingRuns !== undefined && sweeps % options.waitingRuns.everySweeps === 0
          ? { queueName: options.waitingRuns.queueName, graceMs: options.waitingRuns.graceMs }
          : undefined;
      const report = await options.janitor.sweep(options.stalledRuns, waitingRuns);
      options.onSweep?.(report);
    } catch (error) {
      options.onError?.(error);
    }
    schedule();
  }

  function schedule(): void {
    if (stopped) {
      return;
    }
    handle = timers.setTimeout(() => {
      current = runSweep();
    }, options.intervalMs);
  }

  schedule();

  return {
    async stop(): Promise<void> {
      stopped = true;
      if (handle !== undefined) {
        timers.clearTimeout(handle);
        handle = undefined;
      }
      await current;
    },
  };
}
