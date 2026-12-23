import type { RetentionReport, RetentionSweeper } from "@dee/core/internal";
import { startPeriodicLoop } from "./periodic-loop.ts";
import type { Timers } from "./timers.ts";

/**
 * Configuration for `startRetentionLoop`. `onSweep` receives each report and
 * `onError` the errors a sweep survives.
 */
export interface RetentionLoopOptions {
  readonly sweeper: RetentionSweeper;
  readonly intervalMs: number;
  readonly timers?: Timers;
  readonly onSweep?: (report: RetentionReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running retention schedule.
 */
export interface RetentionLoop {
  /** Sweeps now, after the sweep in progress; `false` once the loop stopped. */
  runOnce(): Promise<boolean>;

  /** Cancels the next sweep and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Runs `sweeper.sweep` every `intervalMs`, one sweep at a time: finished
 * tasks move to `task_history` and closed runs past their namespace's
 * retention are purged. A failing sweep is reported to `onError` and does
 * not end the loop.
 */
export function startRetentionLoop(options: RetentionLoopOptions): RetentionLoop {
  return startPeriodicLoop({
    intervalMs: options.intervalMs,
    immediate: false,
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    pass: async () => {
      try {
        const report = await options.sweeper.sweep();
        options.onSweep?.(report);
      } catch (error) {
        options.onError?.(error);
      }
    },
  });
}
