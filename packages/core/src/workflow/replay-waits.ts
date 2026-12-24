import type { WaitForEventOptions, WorkflowContext } from "./context.ts";
import { signalNameOf } from "./define-signal.ts";
import { CancelledError, EventWaitTimeoutError, sleepDurationError } from "./errors.ts";
import { runUnguarded } from "./sandbox.ts";
import { toError, neverSettles } from "./replay-support.ts";
import type { ConditionOutcome } from "./history-feed.ts";
import { type ReplayState, rejectedByCancellation } from "./replay-state.ts";

/**
 * The parts of a workflow context that wait.
 */
export type ReplayWaits = Pick<
  WorkflowContext,
  "sleep" | "waitForEvent" | "condition" | "waitForSignal"
>;

/**
 * Builds the waits of one replay: timers, external events, conditions and
 * signals. With `rejectAfterCancel`, a wait the history does not end is
 * rejected once cancellation was requested.
 */
export function createReplayWaits(replay: ReplayState, rejectAfterCancel: boolean): ReplayWaits {
  const { history, options, commands, issued, signalsAwaited, matcher, feed } = replay;
  const cancelled = rejectAfterCancel && replay.cancelRequested;

  function sleep(durationMs: number): Promise<void> {
    const invalid = sleepDurationError(durationMs);
    if (invalid !== undefined) {
      return Promise.reject(invalid);
    }
    issued.timers += 1;
    const timerId = `timer-${String(issued.timers)}`;
    const recorded = matcher.issue({ kind: "timer", id: timerId, durationMs }, cancelled);

    const firedIndex = history.findIndex(
      (event) => event.type === "timer_fired" && event.timerId === timerId,
    );
    if (firedIndex >= 0) {
      return feed.completedAt(firedIndex, { fulfilled: true, value: undefined });
    }

    if (cancelled) {
      return Promise.reject(new CancelledError());
    }

    if (!recorded) {
      const fireAt = new Date(
        runUnguarded(() => options.clock.now()).getTime() + durationMs,
      ).toISOString();
      commands.push({ type: "start_timer", timerId, fireAt, durationMs });
    }

    return neverSettles();
  }

  function waitForEvent<TPayload>(
    eventName: string,
    waitOptions: WaitForEventOptions,
  ): Promise<TPayload> {
    const { match: key, timeoutMs } = waitOptions;
    if (timeoutMs !== undefined) {
      const invalid = sleepDurationError(timeoutMs);
      if (invalid !== undefined) {
        return Promise.reject(invalid);
      }
    }
    issued.waits += 1;
    const waitId = `wait-${String(issued.waits)}`;
    const recorded = matcher.issue({ kind: "event_wait", id: waitId, eventName, key }, cancelled);
    if (!recorded && !cancelled) {
      const expiresAt =
        timeoutMs === undefined
          ? undefined
          : new Date(runUnguarded(() => options.clock.now()).getTime() + timeoutMs).toISOString();
      commands.push(
        expiresAt === undefined
          ? { type: "wait_for_event", waitId, eventName, key }
          : { type: "wait_for_event", waitId, eventName, key, expiresAt },
      );
    }
    const timer = timeoutMs === undefined ? undefined : sleep(timeoutMs);
    timer?.catch(() => undefined);
    const timerId = `timer-${String(issued.timers)}`;
    const receivedIndex = history.findIndex(
      (event) => event.type === "event_received" && event.waitId === waitId,
    );
    const firedIndex =
      timer === undefined
        ? -1
        : history.findIndex((event) => event.type === "timer_fired" && event.timerId === timerId);
    const received = history[receivedIndex];
    if (received?.type === "event_received" && (firedIndex < 0 || receivedIndex < firedIndex)) {
      return feed.completedAt(receivedIndex, {
        fulfilled: true,
        value: received.payload as TPayload,
      });
    }
    if (firedIndex >= 0) {
      return feed.completedAt<TPayload>(firedIndex, {
        fulfilled: false,
        error: new EventWaitTimeoutError(eventName, key, timeoutMs ?? 0),
      });
    }
    if (cancelled) {
      return rejectedByCancellation<TPayload>(replay);
    }
    return neverSettles<TPayload>();
  }

  function condition(predicate: () => boolean, timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined) {
      const invalid = sleepDurationError(timeoutMs);
      if (invalid !== undefined) {
        return Promise.reject(invalid);
      }
    }
    if (predicate()) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve, reject) => {
      const entry = {
        predicate,
        settle: (outcome: ConditionOutcome): void => {
          if ("error" in outcome) {
            reject(toError(outcome.error));
          } else {
            resolve(outcome.met);
          }
        },
      };
      feed.watch(entry);
      if (timeoutMs === undefined) {
        return;
      }
      sleep(timeoutMs).then(
        () => {
          if (feed.unwatch(entry)) {
            resolve(false);
          }
        },
        (reason: unknown) => {
          if (feed.unwatch(entry)) {
            reject(toError(reason));
          }
        },
      );
    });
  }

  function waitForSignal<TPayload>(
    signal: string | { readonly signalName: string },
  ): Promise<TPayload> {
    const signalName = signalNameOf(signal);
    const consumed = signalsAwaited.get(signalName) ?? 0;
    signalsAwaited.set(signalName, consumed + 1);

    let seen = 0;
    const deliveredIndex = history.findIndex((event) => {
      if (event.type !== "signal_received" || event.signalName !== signalName) {
        return false;
      }
      seen += 1;
      return seen === consumed + 1;
    });
    const delivered = history[deliveredIndex];
    if (delivered?.type === "signal_received") {
      return feed.completedAt(deliveredIndex, {
        fulfilled: true,
        value: delivered.payload as TPayload,
      });
    }
    if (cancelled) {
      return Promise.reject(new CancelledError());
    }
    return neverSettles<TPayload>();
  }

  return { sleep, waitForEvent, condition, waitForSignal };
}
