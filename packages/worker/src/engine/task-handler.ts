import {
  identityPayloadCodec,
  type PayloadCodec,
  NonDeterminismError,
  VersionMismatchError,
  systemClock,
  systemRandomSource,
  withTransaction,
  type ClockSource,
  type Pool,
  type RandomSource,
  type RateLimitRule,
  type StepDefinition,
  type Tracing,
  type WorkflowDefinition,
  type WorkflowHandler,
} from "@dee/core";
import {
  decodeEventPayloads,
  encodeEventPayloads,
  ConcurrencyError,
  commandToEvent,
  createAttemptLog,
  createDeadLetterQueue,
  createPostgresEventStore,
  createResultRecorder,
  createRunCache,
  createStepTaskProcessor,
  createStickyDecider,
  createSharedRateLimiter,
  deferLeasedTask,
  enqueueStepTaskOnClient,
  isTerminalState,
  requeueWithConcurrency,
  resolveConcurrency,
  resolveRateLimitBucket,
  type DecisionStickyClaim,
  type EventStore,
  type LeasedTask,
  type LiveSession,
  type SharedRateLimiter,
  type ResolvedConcurrency,
  type RunState,
  type StickyRouter,
  type StickyDecider,
  type TaskQueue,
  type TimeoutTimers,
  type WorkflowEvent,
  type WaitingOn,
} from "@dee/core/internal";
import { ParkTaskError, TaskReleasedError } from "../errors.ts";
import type { TaskContext, TaskHandler } from "../worker.ts";

/**
 * A workflow definition of any input and result type, as the engine accepts
 * it.
 */
export type AnyWorkflowDefinition = WorkflowDefinition<never>;

/**
 * A step definition of any input and result type, as the engine accepts it.
 */
export type AnyStepDefinition = StepDefinition<never>;

/**
 * What `createEngineTaskHandler` needs. Workflow tasks and step tasks share
 * `queueName`. `buildId` is stamped on the patch markers a decision records.
 * `stepTimers` are the timers step timeouts use. `queueRateLimit` caps the
 * step executions started from `queueName` per period across every worker
 * of the queue; a step's own `rateLimit` is checked before it. A step task
 * that a rate limit refuses goes back to the queue until the window frees
 * a slot, without running and without counting an attempt. `rateLimiter`
 * replaces the Postgres limiter both use. `hostClock` is the clock of this
 * host that decisions and steps read when no `clock` is given (default the
 * system clock). Without `clock`, a timer a decision starts is due at the
 * database's time of its recording plus its duration, whatever `hostClock`
 * reads.
 */
export interface EngineTaskHandlerOptions {
  /**
   * Encodes every user payload this worker writes (workflow commands, step
   * results, heartbeat details) and decodes what it reads before workflow or
   * step code sees it. Defaults to `identityPayloadCodec`.
   */
  readonly payloadCodec?: PayloadCodec;
  readonly pool: Pool;
  readonly queue: TaskQueue;
  readonly queueName: string;
  readonly workflows: readonly AnyWorkflowDefinition[];
  readonly steps: readonly AnyStepDefinition[];
  readonly buildId?: string;
  readonly clock?: ClockSource;
  readonly hostClock?: ClockSource;
  readonly random?: RandomSource;
  readonly stepTimers?: TimeoutTimers;
  readonly tracing?: Tracing;
  readonly maxCachedRuns?: number;
  readonly stickyTimeoutMs?: number;
  readonly queueRateLimit?: RateLimitRule;
  readonly rateLimiter?: SharedRateLimiter;
  readonly router?: StickyRouter;
  readonly workerId?: string;
  readonly onDecision?: (decision: DecisionReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * What one workflow task decided: the run, the outcome of the workflow code,
 * how many events the decision recorded and whether it advanced a cached
 * live session (`cache`) or replayed the history from the top (`replay`).
 * A `superseded` decision has no source.
 */
export interface DecisionReport {
  readonly runId: string;
  readonly workflowType: string;
  readonly outcome: string;
  readonly recordedEvents: number;
  readonly source?: "cache" | "replay";
}

/**
 * Raised when a run's workflow type has no definition in the worker, so no
 * worker of this build can decide the run. The handler parks the task (see
 * `ParkTaskError`), as it does for `NonDeterminismError` and
 * `VersionMismatchError`: the run is not failed, an operator deploys the
 * right build and releases the task.
 */
export class UnknownWorkflowError extends Error {
  constructor(workflowType: string) {
    super(`no workflow registered for type "${workflowType}"`);
    this.name = "UnknownWorkflowError";
  }
}

interface RunRow {
  status: RunState;
  namespace_id: string;
  concurrency_key: string | null;
}

interface StepPayload {
  readonly stepType: string;
  readonly input: unknown;
}

function readStepPayload(payload: unknown, codec: PayloadCodec): StepPayload | undefined {
  if (typeof payload !== "object" || payload === null) {
    return undefined;
  }
  const { stepType, input } = payload as { stepType?: unknown; input?: unknown };
  return typeof stepType === "string" ? { stepType, input: codec.decode(input) } : undefined;
}

const DEFAULT_MAX_CACHED_RUNS = 1000;
const DEFAULT_STICKY_TIMEOUT_MS = 60_000;

function scheduledStepIds(events: readonly WorkflowEvent[]): Set<string> {
  return new Set(
    events.flatMap((event) => (event.type === "step_scheduled" ? [event.stepId] : [])),
  );
}

function scheduledIn(event: WorkflowEvent, stepIds: ReadonlySet<string>): boolean {
  return event.type === "step_scheduled" && stepIds.has(event.stepId);
}

function openStepIds(events: readonly WorkflowEvent[]): WorkflowEvent[] {
  const finished = new Set<string>();
  for (const event of events) {
    if (event.type === "step_completed" || event.type === "step_failed") {
      finished.add(event.stepId);
    }
  }
  return events.filter((event) => event.type === "step_scheduled" && !finished.has(event.stepId));
}

/**
 * Builds the task handler of a worker that runs workflows end to end.
 *
 * A `WORKFLOW_TASK` replays the run's history through the workflow code
 * (through a per-process cache of live sessions), records the decision and
 * makes sure every scheduled step that has no result has a `STEP_TASK`. The
 * recorder already creates the step task in the transaction of the
 * `step_scheduled` event; the check on a suspended decision heals only step
 * tasks lost by other means, such as a task row removed by an operator, and
 * only for `step_scheduled` events that are in the history: a decision the
 * recorder did not record (a redelivered task whose key already has a result)
 * gives no step a task. The steps a decision schedules itself are not
 * checked again: the recorder enqueued their tasks in the transaction that
 * recorded them, and the dead letters are read for the waiting marker
 * only when every open step was scheduled before the decision, since a step
 * it scheduled cannot be dead-lettered yet. A `STEP_TASK` runs the step with its retry policy and timeout, records the
 * result (a step that used all its attempts records `step_failed`) and
 * enqueues a `WORKFLOW_TASK` so the run moves on. The step processor
 * settles a step task itself, in the statement that records its result or
 * through its nack, so the handler marks it settled (see
 * `TaskContext.markSettled`) and the worker sends no second ack. A delivery
 * whose lease was lost settled nothing and is not marked: the worker's own
 * ack is fenced by the lease token and refused. Tasks of closed
 * runs are acknowledged without effect, and redelivered tasks change
 * nothing. A workflow task that decided from a history another writer has
 * since extended records nothing and reports `superseded`. Not every writer
 * enqueues a workflow task with its event (a failed step attempt does not),
 * so before the superseded task is acknowledged the handler enqueues one for
 * the run, visible at once, unless the run has closed meanwhile. The queue
 * merges it with a workflow task the run already has pending, so the run is
 * decided once more and the event that triggered the superseded task is not
 * lost.
 *
 * With `router` and `workerId`, a decision that leaves the run open claims it
 * for this worker (see `createStickyRouter`) and a decision that closes it
 * releases the claim. A failing claim is reported to `onError`; it never
 * fails the task, because the decision is already recorded.
 */
export function createEngineTaskHandler(options: EngineTaskHandlerOptions): TaskHandler {
  const clock = options.clock ?? options.hostClock ?? systemClock;
  const random = options.random ?? systemRandomSource;
  const payloadCodec = options.payloadCodec ?? identityPayloadCodec;
  const store: EventStore = createPostgresEventStore(options.pool);
  const recorder = createResultRecorder(options.pool, undefined, {
    queueName: options.queueName,
    clock,
    databaseTime: options.clock === undefined,
    ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
  });
  const rateLimiter = options.rateLimiter ?? createSharedRateLimiter(options.pool, { clock });
  const workflows = new Map(options.workflows.map((entry) => [entry.workflowType, entry]));
  const steps = new Map(
    options.steps.map((entry) => [entry.stepType, entry as unknown as StepDefinition]),
  );
  const decider: StickyDecider = createStickyDecider({
    cache: createRunCache<LiveSession>({
      maxRuns: options.maxCachedRuns ?? DEFAULT_MAX_CACHED_RUNS,
      stickyTimeoutMs: options.stickyTimeoutMs ?? DEFAULT_STICKY_TIMEOUT_MS,
      clock,
    }),
    decisionOptions: {
      clock,
      ...(options.buildId === undefined ? {} : { buildId: options.buildId }),
    },
  });
  const processor = createStepTaskProcessor({
    pool: options.pool,
    queue: options.queue,
    recorder,
    attempts: createAttemptLog(options.pool),
    deadLetters: createDeadLetterQueue(options.pool),
    lookup: (stepType) => steps.get(stepType),
    clock,
    random,
    payloadCodec,
    ...(options.stepTimers === undefined ? {} : { timers: options.stepTimers }),
    ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
    followUp: {
      queueName: options.queueName,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    },
  });

  async function enqueueWorkflowTask(task: LeasedTask, reason: string): Promise<void> {
    await options.queue.enqueue({
      namespaceId: task.namespaceId,
      runId: task.runId,
      queueName: options.queueName,
      taskType: "WORKFLOW_TASK",
      payload: { reason },
    });
  }

  async function readRun(runId: string): Promise<RunRow | undefined> {
    const result = await options.pool.query<RunRow>(
      "select status, namespace_id, concurrency_key from workflow_runs where id = $1",
      [runId],
    );
    return result.rows[0];
  }

  async function ensureStepTasks(
    namespaceId: string,
    runId: string,
    history: readonly WorkflowEvent[],
    recordedNow: readonly WorkflowEvent[],
  ): Promise<void> {
    const enqueuedNow = scheduledStepIds(recordedNow);
    const pending = openStepIds([...history, ...recordedNow]).filter(
      (event) => !scheduledIn(event, enqueuedNow),
    );
    if (pending.length === 0) {
      return;
    }
    await withTransaction(options.pool, async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [`steps:${runId}`]);
      for (const event of pending) {
        if (event.type !== "step_scheduled") {
          continue;
        }
        await enqueueStepTaskOnClient(client, {
          namespaceId,
          runId,
          queueName: options.queueName,
          stepId: event.stepId,
          stepType: event.stepType,
          input: event.input,
          now: clock.now(),
        });
      }
    });
  }

  async function waitingOnFor(
    runId: string,
    history: readonly WorkflowEvent[],
    decided: readonly WorkflowEvent[],
  ): Promise<WaitingOn | null> {
    const open = openStepIds([...history, ...decided]);
    if (open.length === 0) {
      return "external";
    }
    if (open.some((event) => scheduledIn(event, scheduledStepIds(decided)))) {
      return null;
    }
    const result = await options.pool.query<{ step_id: string }>(
      "select step_id from dead_letters where run_id = $1 and requeued_at is null",
      [runId],
    );
    const deadLettered = new Set(result.rows.map((row) => row.step_id));
    const allDeadLettered = open.every(
      (event) => event.type === "step_scheduled" && deadLettered.has(event.stepId),
    );
    return allDeadLettered ? "dead_letter" : null;
  }

  function stickyClaimFor(outcome: string): DecisionStickyClaim | undefined {
    if (options.router === undefined || options.workerId === undefined) {
      return undefined;
    }
    return {
      workerId: options.workerId,
      claimForMs:
        outcome === "suspended" ? (options.stickyTimeoutMs ?? DEFAULT_STICKY_TIMEOUT_MS) : null,
    };
  }

  async function handOverSupersededTask(task: LeasedTask, workflowType: string): Promise<void> {
    const current = await readRun(task.runId);
    if (current !== undefined && !isTerminalState(current.status)) {
      await enqueueWorkflowTask(task, "superseded");
    }
    options.onDecision?.({
      runId: task.runId,
      workflowType,
      outcome: "superseded",
      recordedEvents: 0,
    });
  }

  async function handleWorkflowTask(task: LeasedTask): Promise<void> {
    const run = await readRun(task.runId);
    if (run === undefined || isTerminalState(run.status)) {
      decider.invalidate(task.runId);
      return;
    }
    const stored = await store.read(task.runId);
    const triggeredAt = stored.at(-1)?.createdAt;
    const recordedHistory = stored.map((entry) => entry.event);
    const history = recordedHistory.map((event) => decodeEventPayloads(payloadCodec, event));
    const started = history[0];
    if (started?.type !== "run_started") {
      throw new Error(`run ${task.runId} does not start with run_started`);
    }
    const definition = workflows.get(started.workflowType);
    if (definition === undefined) {
      throw new UnknownWorkflowError(started.workflowType);
    }
    if (definition.concurrency !== undefined && run.concurrency_key === null) {
      const assigned = resolveConcurrency(
        `workflow "${definition.workflowType}"`,
        definition.concurrency,
        started.input as never,
      );
      await releaseWithConcurrency(task, { run: assigned });
    }
    const { decision, source } = await decider.decide(
      task.runId,
      definition.handler as unknown as WorkflowHandler,
      started.input,
      history,
      triggeredAt,
    );
    const events = decision.commands.map((command) =>
      encodeEventPayloads(payloadCodec, commandToEvent(command)),
    );
    const waitingOn =
      decision.outcome === "suspended" ? await waitingOnFor(task.runId, history, events) : null;
    const sticky = stickyClaimFor(decision.outcome);
    let recorded;
    try {
      recorded = await recorder.recordWorkflowTaskResult({
        runId: task.runId,
        taskKey: task.id,
        expectedSeq: stored.at(-1)?.sequenceNumber ?? 0,
        events,
        waitingOn,
        ...(sticky === undefined ? {} : { sticky }),
      });
    } catch (error) {
      decider.invalidate(task.runId);
      if (error instanceof ConcurrencyError) {
        await handOverSupersededTask(task, started.workflowType);
        return;
      }
      throw error;
    }
    if (!recorded.recorded) {
      decider.invalidate(task.runId);
    }
    options.onDecision?.({
      runId: task.runId,
      workflowType: started.workflowType,
      outcome: decision.outcome,
      recordedEvents: recorded.recorded ? events.length : 0,
      source,
    });
    if (decision.outcome === "suspended") {
      await ensureStepTasks(
        run.namespace_id,
        task.runId,
        recordedHistory,
        recorded.recorded ? events : [],
      );
    }
  }

  async function releaseWithConcurrency(
    task: LeasedTask,
    keys: { readonly run?: ResolvedConcurrency; readonly step?: ResolvedConcurrency },
  ): Promise<never> {
    const released = await requeueWithConcurrency(
      options.pool,
      { taskId: task.id, runId: task.runId, leaseToken: task.leaseToken, ...keys },
      { clock },
    );
    throw new TaskReleasedError(
      task.id,
      released ? "its concurrency key was recorded" : "its lease was lost",
    );
  }

  async function assignStepConcurrency(task: LeasedTask): Promise<void> {
    if (task.stepConcurrencyKey !== null) {
      return;
    }
    const payload = readStepPayload(task.payload, payloadCodec);
    const definition = payload === undefined ? undefined : steps.get(payload.stepType);
    if (payload === undefined || definition?.concurrency === undefined) {
      return;
    }
    const assigned = resolveConcurrency(
      `step "${payload.stepType}"`,
      definition.concurrency,
      payload.input as never,
    );
    await releaseWithConcurrency(task, { step: assigned });
  }

  function stepRateLimits(task: LeasedTask): [string, RateLimitRule][] {
    const payload = readStepPayload(task.payload, payloadCodec);
    const definition = payload === undefined ? undefined : steps.get(payload.stepType);
    const limits: [string, RateLimitRule][] = [];
    if (payload !== undefined && definition?.rateLimit !== undefined) {
      const bucket = resolveRateLimitBucket(
        `step "${payload.stepType}"`,
        `step:${payload.stepType}`,
        definition.rateLimit,
        payload.input as never,
      );
      limits.push([bucket, definition.rateLimit]);
    }
    if (options.queueRateLimit !== undefined) {
      limits.push([`queue:${options.queueName}`, options.queueRateLimit]);
    }
    return limits;
  }

  async function takeStepRateLimits(task: LeasedTask): Promise<void> {
    for (const [bucket, rule] of stepRateLimits(task)) {
      const decision = await rateLimiter.take(bucket, rule);
      if (!decision.allowed) {
        const visibleAt = new Date(clock.now().getTime() + decision.retryAfterMs);
        const released = await deferLeasedTask(
          options.pool,
          { taskId: task.id, leaseToken: task.leaseToken },
          visibleAt,
        );
        throw new TaskReleasedError(
          task.id,
          released
            ? `rate limit "${bucket}" is spent until ${visibleAt.toISOString()}`
            : "its lease was lost",
        );
      }
    }
  }

  async function handleStepTask(task: LeasedTask, context: TaskContext): Promise<void> {
    await assignStepConcurrency(task);
    await takeStepRateLimits(task);
    const outcome = await processor.process(task, { signal: context.signal });
    if (outcome.status !== "lease_lost") {
      context.markSettled?.();
    }
    if (outcome.status === "dead_lettered") {
      await enqueueWorkflowTask(task, "step_completed");
    }
  }

  function parkReason(error: unknown): string | undefined {
    if (
      error instanceof UnknownWorkflowError ||
      error instanceof NonDeterminismError ||
      error instanceof VersionMismatchError
    ) {
      return `${error.name}: ${error.message}`;
    }
    return undefined;
  }

  return async (task, context) => {
    if (task.taskType === "STEP_TASK") {
      await handleStepTask(task, context);
      return;
    }
    try {
      await handleWorkflowTask(task);
    } catch (error) {
      const reason = parkReason(error);
      if (reason === undefined) {
        throw error;
      }
      decider.invalidate(task.runId);
      throw new ParkTaskError(reason, { cause: error });
    }
  };
}
