import type { CatchUpReport, TimerScheduler } from "@dee/core/internal";
import { startPeriodicLoop } from "./periodic-loop.ts";
import type { Timers } from "./timers.ts";

/**
 * Configuration for `startTimerLoop`. `onTick` receives each report and
 * `onError` the errors a tick survives.
 */
export interface TimerLoopOptions {
  readonly scheduler: TimerScheduler;
  readonly intervalMs: number;
  readonly timers?: Timers;
  readonly onTick?: (report: CatchUpReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * A running timer schedule.
 */
export interface TimerLoop {
  /** Fires the timers due now, after the pass in progress; `false` once the loop stopped. */
  runOnce(): Promise<boolean>;

  /** Cancels the next tick and waits for one in progress. */
  stop(): Promise<void>;
}

/**
 * Fires due timers: once immediately, which is the catch-up for everything
 * that came due while the engine was down, and then every `intervalMs`,
 * one pass at a time. A failing pass is reported to `onError` and does not
 * end the loop.
 */
export function startTimerLoop(options: TimerLoopOptions): TimerLoop {
  return startPeriodicLoop({
    intervalMs: options.intervalMs,
    immediate: true,
    ...(options.timers === undefined ? {} : { timers: options.timers }),
    pass: async () => {
      try {
        const report = await options.scheduler.catchUp();
        options.onTick?.(report);
      } catch (error) {
        options.onError?.(error);
      }
    },
  });
}
