import {
  defineUpdate,
  type UpdateDefinition,
  type UpdateReference,
  type UpdateSpec,
} from "./define-update.ts";
import type { CarriedSignal } from "./commands.ts";
import type {
  ChildOptions,
  CompensationHandler,
  ParallelOptions,
  ParallelTask,
  QueryHandler,
  SelectResult,
  WorkflowContext,
} from "./context.ts";
import { queryNameOf } from "./define-signal.ts";
import { CancelledError } from "./errors.ts";
import { createContextValues, type ContextValues } from "./context-values.ts";
import { fulfilledValues, runParallel } from "./parallel.ts";
import type { SearchAttributeUpsert } from "../visibility/search-attributes.ts";
import { neverSettles } from "./replay-support.ts";
import type { HistoryFeed } from "./history-feed.ts";
import type { ReplayState } from "./replay-state.ts";
import {
  deliverUpdates,
  createPatchDecider,
  createSearchAttributeUpserter,
} from "./replay-markers.ts";
import { createReplayWork } from "./replay-work.ts";
import { createReplayWaits } from "./replay-waits.ts";

function chooseNext(
  replay: ReplayState,
  running: ReadonlyMap<number, Promise<unknown>>,
): number | undefined {
  let winner: number | undefined;
  let winnerPosition = Number.POSITIVE_INFINITY;
  for (const [index, promise] of running) {
    const position = replay.feed.positionOf(promise);
    if (position !== undefined && position < winnerPosition) {
      winner = index;
      winnerPosition = position;
    }
  }
  if (winner !== undefined) {
    return winner;
  }
  for (const [index, promise] of running) {
    if (replay.cancelledPromises.has(promise)) {
      return index;
    }
  }
  return undefined;
}

function select<TBranches extends readonly Promise<unknown>[]>(
  feed: HistoryFeed,
  branches: TBranches,
): Promise<SelectResult<Awaited<TBranches[number]>>> {
  for (const branch of branches) {
    branch.catch(() => undefined);
  }
  let winner = -1;
  let winnerPosition = Number.POSITIVE_INFINITY;
  for (const [index, branch] of branches.entries()) {
    const position = feed.positionOf(branch);
    if (position !== undefined && position < winnerPosition) {
      winner = index;
      winnerPosition = position;
    }
  }
  const chosen = branches[winner];
  if (chosen === undefined) {
    return neverSettles();
  }
  return chosen.then(
    (value) => ({ index: winner, value }) as SelectResult<Awaited<TBranches[number]>>,
  );
}

interface ReplayMarkers {
  readonly values: ContextValues;
  readonly decidePatch: (patchId: string) => boolean;
  readonly upsertSearchAttributes: (attributes: SearchAttributeUpsert) => void;
}

function buildContext(
  replay: ReplayState,
  markers: ReplayMarkers,
  rejectAfterCancel: boolean,
): WorkflowContext {
  const { cancelRequested, handlers, compensations, continuation, feed } = replay;
  const work = createReplayWork(replay, rejectAfterCancel);

  function parallel<TResult>(
    tasks: readonly ParallelTask<TResult>[],
    parallelOptions: ParallelOptions | undefined,
    mode: "all" | "allSettled",
  ): Promise<PromiseSettledResult<TResult>[]> {
    return runParallel(tasks, parallelOptions, mode, (running) => chooseNext(replay, running));
  }

  return {
    ...work,
    ...createReplayWaits(replay, rejectAfterCancel),
    executeChild<TResult>(
      workflow: string | { readonly workflowType: string },
      input: unknown,
      childOptions?: ChildOptions,
    ): Promise<TResult> {
      return work.startChild<TResult>(workflow, input, childOptions).result;
    },
    async all<TResult>(
      tasks: readonly ParallelTask<TResult>[],
      parallelOptions?: ParallelOptions,
    ): Promise<TResult[]> {
      return fulfilledValues(await parallel(tasks, parallelOptions, "all"));
    },
    allSettled<TResult>(
      tasks: readonly ParallelTask<TResult>[],
      parallelOptions?: ParallelOptions,
    ): Promise<PromiseSettledResult<TResult>[]> {
      return parallel(tasks, parallelOptions, "allSettled");
    },
    select: (branches) => select(feed, branches),
    setQueryHandler(
      query: string | { readonly queryName: string },
      handler: (argument: never) => unknown,
    ): void {
      handlers.queries.set(queryNameOf(query), handler as QueryHandler);
    },
    setUpdateHandler<TArgument, TResult>(
      update: UpdateReference<TArgument, TResult>,
      spec?: UpdateSpec<TArgument, TResult>,
    ): void {
      const definition = spec === undefined ? update : defineUpdate(update.updateName, spec);
      handlers.updates.set(update.updateName, definition as UpdateDefinition);
    },
    onCancel(handler: CompensationHandler): void {
      compensations.push(handler);
    },
    continueAsNew(input: unknown): Promise<never> {
      if (cancelRequested) {
        return Promise.reject(new CancelledError());
      }
      continuation.requested ??= { input };
      return neverSettles<never>();
    },
    patched(patchId: string): boolean {
      return markers.decidePatch(patchId);
    },
    deprecatePatch(patchId: string): void {
      markers.decidePatch(patchId);
    },
    upsertSearchAttributes: markers.upsertSearchAttributes,
    now: markers.values.now,
    random: markers.values.random,
    uuid: markers.values.uuid,
  };
}

/**
 * What the workflow and its compensations see of one replay.
 */
export interface ReplayContexts {
  readonly workflowContext: WorkflowContext;
  /** The context of compensations: it accepts new work after a cancellation. */
  readonly compensationContext: WorkflowContext;
}

/**
 * Builds the contexts of one replay over `replay`. Both share its command
 * numbering and its feed, so a compensation continues where the workflow
 * stopped.
 */
export function createReplayContexts(replay: ReplayState): ReplayContexts {
  const { history, options, commands } = replay;
  const markers: ReplayMarkers = {
    values: createContextValues(
      options,
      history.flatMap((event) => (event.type === "time_recorded" ? [event.time] : [])),
      () => options.triggeredAt,
      (command) => commands.push(command),
    ),
    decidePatch: createPatchDecider(replay),
    upsertSearchAttributes: createSearchAttributeUpserter(replay),
  };
  deliverUpdates(replay);
  return {
    workflowContext: buildContext(replay, markers, true),
    compensationContext: buildContext(replay, markers, false),
  };
}

/**
 * The signals the history holds and the workflow has not waited for, which
 * `ctx.continueAsNew()` carries to the next run.
 */
export function unconsumedSignals({ history, signalsAwaited }: ReplayState): CarriedSignal[] {
  const seen = new Map<string, number>();
  const carried: CarriedSignal[] = [];
  for (const event of history) {
    if (event.type !== "signal_received") {
      continue;
    }
    const position = seen.get(event.signalName) ?? 0;
    seen.set(event.signalName, position + 1);
    if (position >= (signalsAwaited.get(event.signalName) ?? 0)) {
      carried.push(
        event.signalId === undefined
          ? { signalName: event.signalName, payload: event.payload }
          : { signalName: event.signalName, payload: event.payload, signalId: event.signalId },
      );
    }
  }
  return carried;
}
