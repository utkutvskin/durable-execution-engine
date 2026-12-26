import type { ParentClosePolicy } from "../event-store/events.ts";
import type { QueryDefinition, SignalDefinition } from "./define-signal.ts";
import type { StepReference } from "./define-step.ts";
import type { UpdateDefinition, UpdateReference, UpdateSpec } from "./define-update.ts";
import type { WorkflowDefinition } from "./workflow-registry.ts";
import type { SearchAttributeUpsert } from "../visibility/search-attributes.ts";

/**
 * What `ctx.select()` resolves with: the position in the branch list of the
 * branch that completed first, and the value it completed with.
 */
export interface SelectResult<TValue = unknown> {
  readonly index: number;
  readonly value: TValue;
}

/**
 * A function answering a query: given the optional query argument, returns
 * a value read from the workflow's current state without changing it.
 */
export type QueryHandler = (argument: unknown) => unknown;

/**
 * A compensation registered with `ctx.onCancel()`. It receives a context
 * that keeps scheduling steps, timers and signal waits after cancellation
 * was requested.
 */
export type CompensationHandler = (ctx: WorkflowContext) => Promise<void>;

/**
 * Options for `ctx.startChild()` and `ctx.executeChild()`. `parentClosePolicy`
 * decides what happens to the child when the parent closes and defaults to
 * `cancel`.
 */
export interface ChildOptions {
  readonly parentClosePolicy?: ParentClosePolicy;
  readonly runTimeoutMs?: number;
  readonly executionTimeoutMs?: number;
}

/**
 * A started child workflow. `result` settles with the child's result, or
 * rejects when the child fails, times out, is cancelled or is terminated.
 */
export interface ChildHandle<TResult = unknown> {
  readonly childId: string;
  readonly result: Promise<TResult>;
}

/**
 * Options for `ctx.all()` and `ctx.allSettled()`. `concurrency` bounds how
 * many of the tasks are in flight at once and defaults to all of them.
 */
export interface ParallelOptions {
  readonly concurrency?: number;
}

/**
 * Options for `ctx.waitForEvent()`. `match` is the correlation key an event
 * must carry to be delivered to this wait. `timeoutMs`, when given, rejects
 * the wait with `EventWaitTimeoutError` once that much time passed without a
 * matching event.
 */
export interface WaitForEventOptions {
  readonly match: string;
  readonly timeoutMs?: number;
}

/**
 * A unit of parallel work: a function returning the promise of a
 * `ctx.step()`, `ctx.executeChild()` or `ctx.startChild().result` call,
 * returned as it is and not wrapped in another promise.
 */
export type ParallelTask<TResult = unknown> = () => Promise<TResult>;

/**
 * The API a workflow function is written against: scheduling steps and
 * timers, and reading time and randomness. Every member is backed by a
 * source a worker can substitute at replay time, so the same workflow body
 * makes the same decisions given the same history.
 *
 * Steps, child workflows, signals and queries can be named by their
 * definition (`defineStep`, `defineWorkflow`, `defineSignal`,
 * `defineQuery`) or by their name string. A definition makes the compiler
 * check the input and the result; both forms record the same history.
 */
export interface WorkflowContext {
  /**
   * Runs the step `step` with `input` and resolves with its result. `step`
   * is what `defineStep` returned, with or without a handler. The compiler
   * checks `input` against its input type and types the result.
   */
  step<TInput, TResult>(
    step: StepReference<TInput, TResult>,
    input: NoInfer<TInput>,
  ): Promise<TResult>;
  /**
   * Runs the step registered as `stepType` with `input`. Neither side is
   * checked by the compiler.
   */
  step<TResult = unknown>(stepType: string, input: unknown): Promise<TResult>;
  sleep(durationMs: number): Promise<void>;
  /**
   * Resolves with the payload of the next signal named `signalName` that the
   * run has not consumed yet. The nth call for a name consumes the nth signal
   * of that name, in the order they were recorded, so a signal that arrived
   * before the call is delivered at once. Given a `defineSignal`
   * definition, the payload has the definition's type.
   */
  waitForSignal<TPayload = unknown>(signal: SignalDefinition<TPayload> | string): Promise<TPayload>;
  /**
   * Resolves with the payload of the next external event named `eventName`
   * sent with the correlation key `options.match` (see `sendEvent`). An
   * event sent before the call is delivered too, as long as it is still
   * inside its buffer period. Rejects with `EventWaitTimeoutError` when
   * `options.timeoutMs` passes first; the timeout is a durable timer.
   */
  waitForEvent<TPayload = unknown>(
    eventName: string,
    options: WaitForEventOptions,
  ): Promise<TPayload>;
  /**
   * Resolves `true` once `predicate` returns `true`. The predicate is checked
   * at the call and again every time the run's state may have changed (a
   * step, timer, signal, event, child or update was applied), always at the
   * same points of the history, so replay resolves it at the same point.
   * With `timeoutMs`, resolves `false` when that durable timer fires first.
   * The predicate must only read workflow state. A condition cannot be a
   * branch of `ctx.select()`.
   */
  condition(predicate: () => boolean, timeoutMs?: number): Promise<boolean>;
  /**
   * Resolves with whichever of `branches` (promises from `ctx.step()`,
   * `ctx.sleep()` or `ctx.waitForSignal()`) completed first in the run's
   * recorded history. Replay picks the same branch because the choice is
   * made from the history order, never from timing.
   */
  select<TBranches extends readonly Promise<unknown>[]>(
    branches: TBranches,
  ): Promise<SelectResult<Awaited<TBranches[number]>>>;
  /**
   * Registers the function `queryRun` calls to read `queryName`. The latest
   * registration of a name wins. A handler must only read workflow state.
   * Given a `defineQuery` definition, the compiler checks the handler's
   * argument and result.
   */
  setQueryHandler<TArgument, TResult>(
    query: QueryDefinition<TArgument, TResult>,
    handler: (argument: TArgument) => TResult,
  ): void;
  setQueryHandler(queryName: string, handler: QueryHandler): void;
  /**
   * Registers the update `definition` (see `defineUpdate`). An update sent
   * to the run is validated against the state at the run's current point
   * and, once accepted, its handler runs at the position in the history it
   * was accepted at, so every replay applies the updates in the same order
   * and to the same state. The latest registration of a name wins.
   */
  setUpdateHandler<TArgument, TResult>(definition: UpdateDefinition<TArgument, TResult>): void;
  /**
   * Registers the handler, and the validator when there is one, of an update
   * that `defineUpdate(name)` declared without them.
   */
  setUpdateHandler<TArgument, TResult>(
    update: UpdateReference<TArgument, TResult>,
    spec: UpdateSpec<TArgument, TResult>,
  ): void;
  /**
   * Registers a compensation for work done so far. When the run is
   * cancelled, the compensations run one at a time in reverse registration
   * order, after the step that was running when cancellation was requested
   * has finished. A compensation that throws does not stop the others.
   * Compensations do not run when the run completes, fails or is terminated.
   */
  onCancel(handler: CompensationHandler): void;
  /**
   * Starts the child workflow `workflowType` and returns at once. The call
   * order assigns the child its id, so the same code starts the same
   * children on every replay. A run may start a bounded number of children
   * and fails with `ChildLimitExceededError` past it. Given a
   * `defineWorkflow` definition, the compiler checks `input` and types the
   * result.
   */
  startChild<TInput, TResult>(
    workflow: WorkflowDefinition<TInput, TResult>,
    input: NoInfer<TInput>,
    options?: ChildOptions,
  ): ChildHandle<TResult>;
  startChild<TResult = unknown>(
    workflowType: string,
    input: unknown,
    options?: ChildOptions,
  ): ChildHandle<TResult>;
  /**
   * Starts a child workflow and waits for its result.
   */
  executeChild<TInput, TResult>(
    workflow: WorkflowDefinition<TInput, TResult>,
    input: NoInfer<TInput>,
    options?: ChildOptions,
  ): Promise<TResult>;
  executeChild<TResult = unknown>(
    workflowType: string,
    input: unknown,
    options?: ChildOptions,
  ): Promise<TResult>;
  /**
   * Runs `tasks` in parallel and resolves with their results in task order.
   * Rejects with the error of the task that failed first in the run's
   * history. With `concurrency` set, the next task starts when an earlier one
   * finishes, in history order, so replay starts the same tasks.
   */
  all<TResult>(
    tasks: readonly ParallelTask<TResult>[],
    options?: ParallelOptions,
  ): Promise<TResult[]>;
  /**
   * Like `all`, but never rejects: resolves with the settled outcome of every
   * task, in task order.
   */
  allSettled<TResult>(
    tasks: readonly ParallelTask<TResult>[],
    options?: ParallelOptions,
  ): Promise<PromiseSettledResult<TResult>[]>;
  /**
   * Ends this run and starts a new run of the same workflow type with
   * `input`, in the same chain, so a long-lived workflow keeps its history
   * short. Write `return ctx.continueAsNew(input)`: the returned promise
   * never settles, so nothing after it runs. Steps, timers and children
   * this decision would have started are dropped. Rejects with
   * `CancelledError` once cancellation was requested.
   */
  continueAsNew(input: unknown): Promise<never>;
  /**
   * Gates a code change. Resolves `true` for a run that reaches this call
   * for the first time on this code (the call is recorded, so every replay
   * says `true` again) and `false` for a run whose history already moved
   * past this point on older code. The answer for a `patchId` is the same
   * on every call of one replay. Branch on it: new behavior when `true`,
   * the old behavior when `false`.
   */
  patched(patchId: string): boolean;
  /**
   * Marks that no run can take the old branch of `patchId` any more, so the
   * code no longer branches. Records the patch for runs that reach it for
   * the first time, so code that still calls `patched(patchId)` replays them.
   */
  deprecatePatch(patchId: string): void;
  /**
   * Upserts the run's search attributes: each value replaces the attribute
   * of that name and `null` removes it. The call is recorded, so the run row
   * holds the new values once the decision is stored, a replay matches the
   * nth call against the nth recorded upsert (a different upsert is a
   * `NonDeterminismError`), and the attributes carry over when the run
   * continues as new. Throws `InvalidSearchAttributesError` for a name or
   * value that breaks the rules of `validateSearchAttributeUpsert`.
   */
  upsertSearchAttributes(attributes: SearchAttributeUpsert): void;
  now(): Date;
  random(): number;
  uuid(): string;
}

/**
 * A workflow's implementation: given a `WorkflowContext` and its input,
 * resolves with the run's result or rejects to fail the run.
 */
export type WorkflowHandler<TInput = unknown, TResult = unknown> = (
  ctx: WorkflowContext,
  input: TInput,
) => Promise<TResult>;
