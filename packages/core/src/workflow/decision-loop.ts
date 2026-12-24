import type { WorkflowEvent } from "../event-store/events.ts";
import { toRecordedError } from "./error-serialization.ts";
import type { UpdateDefinition } from "./define-update.ts";
import type { CarriedSignal, WorkflowCommand } from "./commands.ts";
import type { QueryHandler, WorkflowHandler } from "./context.ts";
import { VersionMismatchError } from "./errors.ts";
import { guardAgainstForbiddenApis } from "./sandbox.ts";
import type { ClockSource, RandomSource } from "./sources.ts";
import { toError, drainToQuiescence, isIntegrityError } from "./replay-support.ts";
import { createReplayState } from "./replay-state.ts";
import { createReplayContexts, unconsumedSignals } from "./replay-context.ts";

/**
 * Everything `runDecisionLoop` needs beyond the workflow itself and its
 * recorded history: where to read time and randomness from. There is no
 * `StepRegistry` here, unlike `runWorkflowInMemory` — the decision loop
 * never executes a step's side-effecting body, it only ever reads a
 * completed step's result back out of the history it was given.
 */
export interface DecisionLoopOptions {
  readonly clock: ClockSource;
  /**
   * Overrides the generator behind `ctx.random()` and `ctx.uuid()`. Left
   * out, they come from a generator seeded by `runId` and a per-run
   * counter, which replays the same values on every decision.
   */
  readonly random?: RandomSource;
  /** The run the decision belongs to; seeds `ctx.random()` and `ctx.uuid()`. */
  readonly runId?: string;
  /**
   * When the event that triggered the decision was written. `ctx.now()`
   * answers with it for a call that has no recorded time yet; `clock` is the
   * fallback.
   */
  readonly triggeredAt?: Date;
  readonly maxChildren?: number;
  readonly historyWarningThreshold?: number;
  readonly buildId?: string;
}

/**
 * Attached to a decision whose history has reached the configured
 * `historyWarningThreshold`: a signal that the run should continue as new
 * before its history grows further.
 */
export interface HistoryWarning {
  readonly eventCount: number;
  readonly threshold: number;
}

/**
 * The outcome of one decision: replaying `handler` against a history either
 * runs it to completion (`completed` / `failed`, exactly as
 * `runWorkflowInMemory` reports it), or the replay reaches a step or timer
 * the history has no result for yet and stops there (`suspended`). In every
 * case `commands` holds only the commands this decision newly discovered —
 * anything already implied by the given history is never repeated. Once the
 * history holds a `cancel_requested` event the decision is `cancelled` after
 * every compensation has finished and `suspended` until then. A workflow that
 * called `ctx.continueAsNew()` ends as `continued_as_new` with a single
 * `continue_as_new` command. `historyWarning` is present once the history
 * holds at least `historyWarningThreshold` events.
 */
export type DecisionResult<TResult = unknown> = (
  | {
      readonly outcome: "completed";
      readonly result: TResult;
      readonly commands: readonly WorkflowCommand[];
    }
  | {
      readonly outcome: "failed";
      readonly error: Error;
      readonly commands: readonly WorkflowCommand[];
    }
  | { readonly outcome: "suspended"; readonly commands: readonly WorkflowCommand[] }
  | { readonly outcome: "cancelled"; readonly commands: readonly WorkflowCommand[] }
  | {
      readonly outcome: "continued_as_new";
      readonly input: unknown;
      readonly commands: readonly WorkflowCommand[];
    }
) & { readonly historyWarning?: HistoryWarning };

/**
 * The state a replay stopped in: how the handler settled (`undefined` when
 * it is still waiting), the commands it newly discovered, and the query
 * and update handlers it had registered by then.
 */
export interface ReplayOutcome<TResult> {
  readonly settled:
    | { readonly outcome: "completed"; readonly result: TResult }
    | { readonly outcome: "failed"; readonly error: Error }
    | undefined;
  readonly commands: WorkflowCommand[];
  readonly queryHandlers: ReadonlyMap<string, QueryHandler>;
  readonly updateHandlers: ReadonlyMap<string, UpdateDefinition>;
  readonly continuation:
    { readonly input: unknown; readonly signals: readonly CarriedSignal[] } | undefined;
  readonly unconsultedPatches: readonly string[];
  readonly unissuedCommand: Error | undefined;
  readonly cancellation:
    | { readonly requested: false }
    | { readonly requested: true; readonly reason?: string; readonly compensated: boolean };
}

/**
 * Replays `handler` over `history` under the forbidden API guard and
 * reports where it stopped, without turning the stop into a decision. Both
 * `runDecisionLoop` and `runQuery` are built on it.
 */
export async function replayHistory<TInput, TResult>(
  handler: WorkflowHandler<TInput, TResult>,
  input: TInput,
  history: readonly WorkflowEvent[],
  options: DecisionLoopOptions,
): Promise<ReplayOutcome<TResult>> {
  const replay = createReplayState(history, options);
  const { commands, handlers, integrity, compensations, inFlightSteps, continuation } = replay;
  const { workflowContext, compensationContext } = createReplayContexts(replay);
  const cancelEvent = history.find(
    (event): event is Extract<WorkflowEvent, { type: "cancel_requested" }> =>
      event.type === "cancel_requested",
  );
  let settled: ReplayOutcome<TResult>["settled"];
  let handlerDone = false;
  let compensated = false;

  const recordedCompensationFailures = new Set(
    history.flatMap((event) => (event.type === "compensation_failed" ? [event.index] : [])),
  );

  async function runCompensations(): Promise<void> {
    for (let index = compensations.length - 1; index >= 0; index -= 1) {
      const compensation = compensations[index];
      if (compensation === undefined) {
        continue;
      }
      try {
        await compensation(compensationContext);
      } catch (reason: unknown) {
        if (isIntegrityError(reason)) {
          settled = { outcome: "failed", error: reason };
        } else if (!recordedCompensationFailures.has(index)) {
          commands.push({
            type: "record_compensation_failure",
            index,
            error: toRecordedError(reason),
          });
        }
      }
    }
    compensated = true;
  }

  await guardAgainstForbiddenApis(async () => {
    void handler(workflowContext, input)
      .then(
        (result) => {
          settled = { outcome: "completed", result };
        },
        (reason: unknown) => {
          settled = { outcome: "failed", error: toError(reason) };
        },
      )
      .then(() => {
        handlerDone = true;
      });

    await drainToQuiescence();
    await replay.feed.run();

    if (cancelEvent !== undefined && (handlerDone || inFlightSteps.size === 0)) {
      void runCompensations();
      await drainToQuiescence();
      await replay.feed.run();
    }
  });

  if (integrity.error !== undefined) {
    settled = { outcome: "failed", error: integrity.error };
  }

  let unissuedCommand: Error | undefined;
  try {
    replay.matcher.assertAllIssued();
  } catch (reason: unknown) {
    unissuedCommand = toError(reason);
  }

  const unconsultedPatches = [
    ...new Set(
      history.flatMap((event) =>
        event.type === "patch_recorded" && !replay.consultedPatches.has(event.patchId)
          ? [event.patchId]
          : [],
      ),
    ),
  ];
  const continued =
    continuation.requested === undefined
      ? undefined
      : { input: continuation.requested.input, signals: unconsumedSignals(replay) };
  if (cancelEvent === undefined) {
    return {
      settled,
      commands,
      queryHandlers: handlers.queries,
      updateHandlers: handlers.updates,
      continuation: continued,
      unconsultedPatches,
      unissuedCommand,
      cancellation: { requested: false },
    };
  }
  return {
    settled,
    commands,
    queryHandlers: handlers.queries,
    updateHandlers: handlers.updates,
    continuation: continued,
    unconsultedPatches,
    unissuedCommand,
    cancellation: {
      requested: true,
      ...(cancelEvent.reason === undefined ? {} : { reason: cancelEvent.reason }),
      compensated,
    },
  };
}

/**
 * Refuses a decision whose history holds patches the replaying code never
 * asked about, naming the builds that recorded them.
 */
export function throwOnVersionMismatch(
  history: readonly WorkflowEvent[],
  unconsultedPatches: readonly string[],
  options: DecisionLoopOptions,
): void {
  if (unconsultedPatches.length === 0) {
    return;
  }
  const recordedBy = new Set<string>();
  for (const event of history) {
    if (
      event.type === "patch_recorded" &&
      event.buildId !== undefined &&
      unconsultedPatches.includes(event.patchId)
    ) {
      recordedBy.add(event.buildId);
    }
  }
  throw new VersionMismatchError(unconsultedPatches, [...recordedBy], options.buildId);
}

async function decide<TInput, TResult>(
  handler: WorkflowHandler<TInput, TResult>,
  input: TInput,
  history: readonly WorkflowEvent[],
  options: DecisionLoopOptions,
): Promise<DecisionResult<TResult>> {
  const { settled, commands, cancellation, continuation, unconsultedPatches, unissuedCommand } =
    await replayHistory(handler, input, history, options);
  throwOnVersionMismatch(history, unconsultedPatches, options);
  if (settled?.outcome === "failed" && isIntegrityError(settled.error)) {
    throw settled.error;
  }
  if (unissuedCommand !== undefined) {
    throw unissuedCommand;
  }
  if (cancellation.requested) {
    if (!cancellation.compensated) {
      return { outcome: "suspended", commands };
    }
    commands.push(
      cancellation.reason === undefined
        ? { type: "cancel_run" }
        : { type: "cancel_run", reason: cancellation.reason },
    );
    return { outcome: "cancelled", commands };
  }
  if (continuation !== undefined) {
    return {
      outcome: "continued_as_new",
      input: continuation.input,
      commands: [
        ...commands.filter((command) => command.type === "upsert_search_attributes"),
        continuation.signals.length === 0
          ? { type: "continue_as_new", input: continuation.input }
          : { type: "continue_as_new", input: continuation.input, signals: continuation.signals },
      ],
    };
  }
  if (settled === undefined) {
    return { outcome: "suspended", commands };
  }
  if (settled.outcome === "completed") {
    commands.push({ type: "complete_run", result: settled.result });
    return { outcome: "completed", result: settled.result, commands };
  }
  commands.push({ type: "fail_run", error: toRecordedError(settled.error) });
  return { outcome: "failed", error: settled.error, commands };
}

/**
 * Rebuilds a workflow's decision from its recorded history: runs `handler`
 * from the start, serving every already-recorded step and timer its result
 * straight out of `history` instead of executing it, and stops the moment
 * it reaches one that has none yet. No step handler is ever invoked here —
 * that is a worker's job when it acts on a `schedule_step` command, not the
 * decision loop's.
 *
 * Because replay always starts the handler over from the top and walks the
 * exact same `ctx.step()` / `ctx.sleep()` call sequence, feeding it the
 * same history twice produces the same decision twice: this is what makes
 * the workflow function itself the single source of truth for a run's
 * control flow, with the history only ever supplying results, never
 * control-flow branches.
 *
 * The handler runs with `Date.now`, `Math.random` and `setTimeout` guarded
 * (see `guardAgainstForbiddenApis`): a workflow that calls one of them
 * directly, instead of `ctx.now()` / `ctx.random()` / `ctx.sleep()`, fails
 * with a `ForbiddenApiError`. A `ctx.step()` call whose `stepType` or
 * `input` disagrees with the `step_scheduled` event history already
 * recorded for that `stepId` fails with a `NonDeterminismError`. Both are
 * engine-integrity failures rather than ordinary workflow failures, so
 * `runDecisionLoop` rethrows them instead of reporting them as a
 * `fail_run` outcome.
 */
export async function runDecisionLoop<TInput, TResult>(
  handler: WorkflowHandler<TInput, TResult>,
  input: TInput,
  history: readonly WorkflowEvent[],
  options: DecisionLoopOptions,
): Promise<DecisionResult<TResult>> {
  const decision = await decide(handler, input, history, options);
  const threshold = options.historyWarningThreshold;
  if (threshold === undefined || history.length < threshold) {
    return decision;
  }
  return { ...decision, historyWarning: { eventCount: history.length, threshold } };
}
