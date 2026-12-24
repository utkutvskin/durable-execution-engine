import type { ChildHandle, ChildOptions, WorkflowContext } from "./context.ts";
import { stepTypeOf, workflowTypeOf } from "./define-signal.ts";
import { CancelledError, ChildLimitExceededError, StepFailedError } from "./errors.ts";
import { reconstructError, neverSettles } from "./replay-support.ts";
import { type ReplayState, rejectedByCancellation } from "./replay-state.ts";

/**
 * How many child workflows one run may start when `DecisionLoopOptions`
 * does not say otherwise.
 */
export const DEFAULT_MAX_CHILDREN = 1000;

/**
 * The parts of a workflow context that run something outside the workflow.
 */
export interface ReplayWork {
  readonly step: WorkflowContext["step"];
  startChild<TResult>(
    workflow: string | { readonly workflowType: string },
    input: unknown,
    childOptions?: ChildOptions,
  ): ChildHandle<TResult>;
}

/**
 * Builds `ctx.step()` and `ctx.startChild()` of one replay. With
 * `rejectAfterCancel`, new work is refused once cancellation was requested.
 */
export function createReplayWork(replay: ReplayState, rejectAfterCancel: boolean): ReplayWork {
  const { history, options, commands, inFlightSteps, issued, matcher, feed } = replay;
  const cancelled = rejectAfterCancel && replay.cancelRequested;
  const maxChildren = options.maxChildren ?? DEFAULT_MAX_CHILDREN;

  function step<TResult>(
    step: string | { readonly stepType: string },
    input: unknown,
  ): Promise<TResult> {
    const stepType = stepTypeOf(step);
    issued.steps += 1;
    const stepId = `step-${String(issued.steps)}`;

    const recorded = matcher.issue({ kind: "step", id: stepId, stepType, input }, cancelled);

    const finishedIndex = history.findIndex(
      (event) =>
        (event.type === "step_completed" || event.type === "step_failed") &&
        event.stepId === stepId,
    );
    const finished = history[finishedIndex];
    if (finished?.type === "step_completed") {
      return feed.completedAt(finishedIndex, {
        fulfilled: true,
        value: finished.result as TResult,
      });
    }
    if (finished?.type === "step_failed") {
      return feed.completedAt(finishedIndex, {
        fulfilled: false,
        error:
          finished.exhausted === true
            ? new StepFailedError(stepId, stepType, reconstructError(finished.error))
            : reconstructError(finished.error),
      });
    }

    if (!recorded) {
      if (cancelled) {
        return Promise.reject(new CancelledError());
      }
      commands.push({ type: "schedule_step", stepId, stepType, input });
    }

    if (cancelled) {
      inFlightSteps.add(stepId);
    }
    return neverSettles<TResult>();
  }

  function startChild<TResult>(
    workflow: string | { readonly workflowType: string },
    input: unknown,
    childOptions?: ChildOptions,
  ): ChildHandle<TResult> {
    const workflowType = workflowTypeOf(workflow);
    issued.children += 1;
    if (issued.children > maxChildren) {
      throw new ChildLimitExceededError(maxChildren);
    }
    const childId = `child-${String(issued.children)}`;
    const parentClosePolicy = childOptions?.parentClosePolicy ?? "cancel";

    const recorded = matcher.issue({ kind: "child", id: childId, workflowType, input }, cancelled);
    if (!recorded) {
      if (cancelled) {
        throw new CancelledError();
      }
      commands.push({
        type: "start_child",
        childId,
        workflowType,
        input,
        parentClosePolicy,
        ...(childOptions?.runTimeoutMs === undefined
          ? {}
          : { runTimeoutMs: childOptions.runTimeoutMs }),
        ...(childOptions?.executionTimeoutMs === undefined
          ? {}
          : { executionTimeoutMs: childOptions.executionTimeoutMs }),
      });
    }

    const finishedIndex = history.findIndex(
      (event) =>
        (event.type === "child_completed" || event.type === "child_failed") &&
        event.childId === childId,
    );
    const finished = history[finishedIndex];
    let result: Promise<TResult>;
    if (finished?.type === "child_completed") {
      result = feed.completedAt(finishedIndex, {
        fulfilled: true,
        value: finished.result as TResult,
      });
    } else if (finished?.type === "child_failed") {
      result = feed.completedAt(finishedIndex, {
        fulfilled: false,
        error: reconstructError(finished.error),
      });
    } else if (cancelled) {
      result = rejectedByCancellation<TResult>(replay);
    } else {
      result = neverSettles<TResult>();
    }
    return { childId, result };
  }

  return { step, startChild };
}
