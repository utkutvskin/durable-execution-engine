import { isDeepStrictEqual } from "node:util";
import type { WorkflowEvent } from "../event-store/events.ts";
import type { WorkflowCommand } from "./commands.ts";
import type { QueryHandler, WorkflowContext, WorkflowHandler } from "./context.ts";
import type { DecisionLoopOptions, DecisionResult } from "./decision-loop.ts";
import { queryNameOf, signalNameOf, stepTypeOf } from "./define-signal.ts";
import { toRecordedError } from "./error-serialization.ts";
import { StepFailedError, sleepDurationError } from "./errors.ts";
import { commandToEvent } from "./command-events.ts";
import {
  createCommandMatcher,
  recordedCommandOf,
  sameCommand,
  type CommandShape,
} from "./command-matcher.ts";
import { createContextValues } from "./context-values.ts";
import {
  drainToQuiescence,
  isIntegrityError,
  reconstructError,
  toError,
} from "./replay-support.ts";
import { guardAgainstForbiddenApis, runUnguarded } from "./sandbox.ts";

/**
 * What `LiveSession.advance` reports. `decided` carries the decision for the
 * history seen so far. `unsupported` means the workflow used a feature a live
 * session does not resume (children, parallel helpers, `select`, compensation
 * handlers, update handlers or `continueAsNew`), or the history holds an event of such a
 * feature; the caller must decide with a full replay instead. `diverged`
 * means the history handed in is not a continuation of what the session has
 * seen, or the session already finished; the caller must drop the session
 * and replay from scratch.
 */
export type LiveAdvance =
  | { readonly status: "decided"; readonly decision: DecisionResult }
  | { readonly status: "unsupported" }
  | { readonly status: "diverged" };

/**
 * A workflow execution kept alive between decisions. The first `advance`
 * replays the whole history; every later one only feeds the events recorded
 * since, resolving the waits that were suspended, so the handler is not run
 * from the top again. Its state is a pure function of the events it has been
 * fed, which is why a stale session that is advanced with a longer history
 * still decides what a full replay would.
 */
export interface LiveSession {
  /** How many history events the session has consumed. */
  readonly eventCount: number;
  /**
   * Feeds `history` (the whole history, oldest first) and decides.
   * `triggeredAt` is when the event that triggered the decision was written;
   * `ctx.now()` answers with it.
   */
  advance(history: readonly WorkflowEvent[], triggeredAt?: Date): Promise<LiveAdvance>;
}

type Attempt<TValue> = (
  resolve: (value: TValue) => void,
  reject: (reason: Error) => void,
) => boolean;

interface Waiter {
  readonly key: string;
  tryResolve(): boolean;
}

interface Waiters {
  notify(key: string): boolean;
  waitFor<TValue>(key: string, attempt: Attempt<TValue>): Promise<TValue>;
}

function createWaiters(): Waiters {
  const waiters = new Map<string, Waiter[]>();

  function register(waiter: Waiter): void {
    if (waiter.tryResolve()) {
      return;
    }
    const existing = waiters.get(waiter.key);
    if (existing === undefined) {
      waiters.set(waiter.key, [waiter]);
    } else {
      existing.push(waiter);
    }
  }

  function notify(key: string): boolean {
    const pending = waiters.get(key);
    if (pending === undefined) {
      return false;
    }
    const remaining = pending.filter((waiter) => !waiter.tryResolve());
    if (remaining.length === 0) {
      waiters.delete(key);
    } else {
      waiters.set(key, remaining);
    }
    return remaining.length < pending.length;
  }

  function waitFor<TValue>(key: string, attempt: Attempt<TValue>): Promise<TValue> {
    return new Promise<TValue>((resolve, reject) => {
      register({ key, tryResolve: () => attempt(resolve, reject) });
    });
  }

  return { notify, waitFor };
}

function isSupportedEvent(event: WorkflowEvent): boolean {
  switch (event.type) {
    case "run_started":
    case "step_scheduled":
    case "step_completed":
    case "step_failed":
    case "step_attempt_failed":
    case "timer_started":
    case "timer_fired":
    case "signal_received":
    case "time_recorded":
      return true;
    default:
      return false;
  }
}

function commandShapesOf(events: readonly WorkflowEvent[]): CommandShape[] {
  return events.flatMap((event) => recordedCommandOf(event) ?? []);
}

function timesOf(events: readonly WorkflowEvent[]): string[] {
  return events.flatMap((event) => (event.type === "time_recorded" ? [event.time] : []));
}

/**
 * Creates a `LiveSession` for one run of `handler`. See `LiveSession` for the
 * contract; `createStickyDecider` is the intended caller.
 */
export function createLiveSession<TInput, TResult>(
  handler: WorkflowHandler<TInput, TResult>,
  input: TInput,
  options: DecisionLoopOptions,
): LiveSession {
  const history: WorkflowEvent[] = [];
  const matcher = createCommandMatcher();
  const finishedSteps = new Map<string, WorkflowEvent>();
  const firedTimers = new Set<string>();
  const signals = new Map<string, unknown[]>();
  const signalConsumption = new Map<string, number>();
  const waiters = createWaiters();
  const queryHandlers = new Map<string, QueryHandler>();
  const recordedTimes: string[] = [];
  let triggeredAt: Date | undefined;
  let commands: WorkflowCommand[] = [];
  let emitted: readonly WorkflowCommand[] = [];
  let stepSequence = 0;
  let timerSequence = 0;
  const flags = { unsupported: false };

  function hasUnsupportedFeature(): boolean {
    return flags.unsupported;
  }
  let started = false;
  let finished = false;
  let settled:
    | { readonly outcome: "completed"; readonly result: TResult }
    | { readonly outcome: "failed"; readonly error: Error }
    | undefined;

  function index(event: WorkflowEvent): void {
    history.push(event);
    const command = recordedCommandOf(event);
    if (command !== undefined) {
      matcher.record([command]);
    }
    if (event.type === "time_recorded") {
      recordedTimes.push(event.time);
    }
  }

  function deliver(event: WorkflowEvent): boolean {
    switch (event.type) {
      case "step_completed":
      case "step_failed":
        finishedSteps.set(event.stepId, event);
        return waiters.notify(`step:${event.stepId}`);
      case "timer_fired":
        firedTimers.add(event.timerId);
        return waiters.notify(`timer:${event.timerId}`);
      case "signal_received": {
        const list = signals.get(event.signalName) ?? [];
        list.push(event.payload);
        signals.set(event.signalName, list);
        return waiters.notify(`signal:${event.signalName}`);
      }
      default:
        return false;
    }
  }

  function flagUnsupported<TValue>(): Promise<TValue> {
    flags.unsupported = true;
    return new Promise<TValue>(() => undefined);
  }

  const values = createContextValues(
    options,
    recordedTimes,
    () => triggeredAt,
    (command) => commands.push(command),
  );

  const context: WorkflowContext = {
    startChild: () => {
      flags.unsupported = true;
      return { childId: "", result: new Promise<never>(() => undefined) };
    },
    executeChild: () => flagUnsupported(),
    all: () => flagUnsupported(),
    allSettled: () => flagUnsupported(),
    select: () => flagUnsupported(),
    waitForEvent: () => flagUnsupported(),
    condition: () => flagUnsupported(),
    continueAsNew: () => flagUnsupported(),
    onCancel: () => {
      flags.unsupported = true;
    },
    step<TResult>(
      step: string | { readonly stepType: string },
      stepInput: unknown,
    ): Promise<TResult> {
      const stepType = stepTypeOf(step);
      stepSequence += 1;
      const stepId = `step-${String(stepSequence)}`;
      const recorded = matcher.issue({ kind: "step", id: stepId, stepType, input: stepInput });
      if (!recorded) {
        commands.push({ type: "schedule_step", stepId, stepType, input: stepInput });
      }
      return waiters.waitFor<TResult>(`step:${stepId}`, (resolve, reject) => {
        const done = finishedSteps.get(stepId);
        if (done?.type === "step_completed") {
          resolve(done.result as TResult);
          return true;
        }
        if (done?.type === "step_failed") {
          const cause = reconstructError(done.error);
          reject(done.exhausted === true ? new StepFailedError(stepId, stepType, cause) : cause);
          return true;
        }
        return false;
      });
    },
    sleep(durationMs: number): Promise<void> {
      const invalid = sleepDurationError(durationMs);
      if (invalid !== undefined) {
        return Promise.reject(invalid);
      }
      timerSequence += 1;
      const timerId = `timer-${String(timerSequence)}`;
      const recorded = matcher.issue({ kind: "timer", id: timerId, durationMs });
      if (!recorded) {
        const fireAt = new Date(
          runUnguarded(() => options.clock.now()).getTime() + durationMs,
        ).toISOString();
        commands.push({ type: "start_timer", timerId, fireAt, durationMs });
      }
      return waiters.waitFor<undefined>(`timer:${timerId}`, (resolve) => {
        if (!firedTimers.has(timerId)) {
          return false;
        }
        resolve(undefined);
        return true;
      });
    },
    waitForSignal<TPayload>(signal: string | { readonly signalName: string }): Promise<TPayload> {
      const signalName = signalNameOf(signal);
      const index = signalConsumption.get(signalName) ?? 0;
      signalConsumption.set(signalName, index + 1);
      return waiters.waitFor<TPayload>(`signal:${signalName}`, (resolve) => {
        const list = signals.get(signalName) ?? [];
        if (index >= list.length) {
          return false;
        }
        resolve(list[index] as TPayload);
        return true;
      });
    },
    setQueryHandler(
      query: string | { readonly queryName: string },
      queryHandler: (argument: never) => unknown,
    ): void {
      queryHandlers.set(queryNameOf(query), queryHandler as QueryHandler);
    },
    setUpdateHandler: () => {
      flags.unsupported = true;
    },
    patched: () => {
      flags.unsupported = true;
      return false;
    },
    deprecatePatch: () => {
      flags.unsupported = true;
    },
    upsertSearchAttributes: () => {
      flags.unsupported = true;
    },
    now: values.now,
    random: values.random,
    uuid: values.uuid,
  };

  function emittedAreRecorded(slice: readonly WorkflowEvent[]): boolean {
    const emittedEvents = emitted.map(commandToEvent);
    const recordedShapes = commandShapesOf(slice);
    const recordedTimesNow = timesOf(slice);
    return (
      commandShapesOf(emittedEvents).every((shape, position) => {
        const recorded = recordedShapes[position];
        return recorded !== undefined && sameCommand(recorded, shape);
      }) && timesOf(emittedEvents).every((time, position) => recordedTimesNow[position] === time)
    );
  }

  function buildDecision(): DecisionResult {
    const threshold = options.historyWarningThreshold;
    const warning =
      threshold !== undefined && history.length >= threshold
        ? { historyWarning: { eventCount: history.length, threshold } }
        : {};
    if (settled === undefined) {
      return { outcome: "suspended", commands, ...warning };
    }
    finished = true;
    if (settled.outcome === "completed") {
      commands.push({ type: "complete_run", result: settled.result });
      return { outcome: "completed", result: settled.result, commands, ...warning };
    }
    commands.push({ type: "fail_run", error: toRecordedError(settled.error) });
    return { outcome: "failed", error: settled.error, commands, ...warning };
  }

  return {
    get eventCount(): number {
      return history.length;
    },

    async advance(full: readonly WorkflowEvent[], trigger?: Date): Promise<LiveAdvance> {
      triggeredAt = trigger;
      const seen = history.length;
      if (finished || flags.unsupported || full.length < seen) {
        return { status: "diverged" };
      }
      const last = history[seen - 1];
      if (last !== undefined && !isDeepStrictEqual(full[seen - 1], last)) {
        return { status: "diverged" };
      }
      const slice = full.slice(seen);
      if (!slice.every(isSupportedEvent)) {
        flags.unsupported = true;
        return { status: "unsupported" };
      }
      if (!emittedAreRecorded(slice)) {
        return { status: "diverged" };
      }
      commands = [];

      await guardAgainstForbiddenApis(async () => {
        for (const event of slice) {
          index(event);
        }
        if (!started) {
          started = true;
          void handler(context, input).then(
            (result) => {
              settled = { outcome: "completed", result };
            },
            (reason: unknown) => {
              settled = { outcome: "failed", error: toError(reason) };
            },
          );
        }
        await drainToQuiescence();
        for (const event of slice) {
          if (deliver(event)) {
            await drainToQuiescence();
          }
        }
      });

      if (hasUnsupportedFeature()) {
        return { status: "unsupported" };
      }
      if (settled?.outcome === "failed" && isIntegrityError(settled.error)) {
        finished = true;
        throw settled.error;
      }
      try {
        matcher.assertAllIssued();
      } catch (reason: unknown) {
        finished = true;
        throw reason;
      }
      const decision = buildDecision();
      emitted = commands;
      return { status: "decided", decision };
    },
  };
}
