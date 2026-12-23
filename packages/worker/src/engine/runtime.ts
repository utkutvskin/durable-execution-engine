import {
  createEngineMetrics,
  createDirectoryArchive,
  systemClock,
  type ClockSource,
  type DequeueFeatures,
  type EngineMetrics,
  type Pool,
  type RandomSource,
  type RateLimitRule,
  type RecoveryMetrics,
  type RetentionPolicy,
  type RunEventArchive,
  type ScheduleManager,
  type Tracing,
  type PayloadCodec,
} from "@dee/core";
import {
  createBatchOperationDefinitions,
  createBatchOperationRunner,
  createHistoryCompactor,
  createJanitor,
  createPendingStartFirer,
  createPartitionMaintainer,
  createRetentionSweeper,
  createStickyRouter,
  createWorkerHeartbeats,
  createScheduleManager,
  createTaskQueue,
  createSessionConnector,
  createTimerScheduler,
  type TaskType,
} from "@dee/core/internal";
import { startCompactorLoop, type CompactorLoop } from "../compactor-loop.ts";
import { startRetentionLoop, type RetentionLoop } from "../retention-loop.ts";
import {
  DEFAULT_PARTITION_INTERVAL_MS,
  startPartitionLoop,
  type PartitionLoop,
} from "../partition-loop.ts";
import { createWorkerIdentity } from "../identity.ts";
import {
  DEFAULT_WAITING_RUN_SWEEP_EVERY,
  startJanitorLoop,
  type JanitorLoop,
} from "../janitor-loop.ts";
import {
  DEFAULT_WORKER_HEARTBEAT_MS,
  startWorkerHeartbeatLoop,
  type WorkerHeartbeatLoop,
} from "../heartbeat-loop.ts";
import { startLeaderElection, type LeaderElection } from "../leader-election.ts";
import { startWakeupListener, type WakeupListener } from "../wakeup-listener.ts";
import { startScheduleLoop, type ScheduleLoop } from "../schedule-loop.ts";
import { startTimerLoop, type TimerLoop } from "../timer-loop.ts";
import type { Timers } from "../timers.ts";
import { createWorker, type NackBackoff, type StopResult, type Worker } from "../worker.ts";
import {
  createEngineTaskHandler,
  type AnyStepDefinition,
  type AnyWorkflowDefinition,
  type DecisionReport,
} from "./task-handler.ts";

/**
 * Configuration of `startEngine`. The loops run every `loopIntervalMs`
 * (default 1000); the janitor reclaims leases and recovers runs that made no
 * progress for `stalledRunGraceMs` (default 60000). Every
 * `waitingRunSweepEvery`-th sweep (default `DEFAULT_WAITING_RUN_SWEEP_EVERY`)
 * also heals the waiting runs whose workflow task was lost, once their
 * newest event is `stalledRunGraceMs` old. A task whose handler
 * fails is redelivered after `nackBackoff` (default 250 ms doubling up to
 * 30 s, from `task.attempts`) and quarantined after `maxHandlerAttempts`
 * failed deliveries (default 8) or `poisonThreshold` lost leases (default 3).
 * `onError` receives every error the engine survives.
 *
 * `stickyRouting` (default true) makes the engine claim each open run it
 * decides and leave the workflow tasks of runs another live worker has
 * claimed to that worker, so decisions advance a cached session instead of
 * replaying the history. While sticky routing is on, the engine beats every
 * `workerHeartbeatMs` (default `DEFAULT_WORKER_HEARTBEAT_MS`); the janitor
 * releases the claims of a worker that stopped beating, so the runs of a
 * crashed worker move to a live one within a few beats instead of after
 * `stickyTimeoutMs`. Sticky routing off also takes stickiness out of the
 * engine's dequeue (`dequeueFeatures`). `compaction` adds a loop that compacts closed runs
 * every `intervalMs` under `policy` (`batchSize` runs per sweep).
 * `retention` (on by default, `false` turns it off) runs a retention sweep
 * every `intervalMs` (default `loopIntervalMs`): completed tasks older than
 * `finishedTaskGraceMs` move to `task_history`, and closed runs are purged
 * in every namespace with a retention (`closedRunRetentionMs`, or the
 * namespace's own; see `createRetentionSweeper`). Without either, no run
 * data is deleted.
 * `partitions` (on by default, `false` turns it off) maintains the
 * `run_events` partitions at once and every `intervalMs` (default
 * `DEFAULT_PARTITION_INTERVAL_MS`): it creates `aheadDays` of partitions
 * ahead and drops a partition once retention purged every run created in
 * it, after writing it to `archive` or to `archiveDirectory` (see
 * `createPartitionMaintainer`).
 * `engine.metrics` renders the eleven engine metrics: task latency is filled
 * from the worker, the reclaimed lease count from the janitor of this
 * engine, and `dee_leader` is 1 while this engine leads its queue.
 *
 * Workflow tasks and step tasks run in two separate pools, so steps that take
 * long never hold up a decision: `workflowConcurrency` decisions and
 * `stepConcurrency` steps run at once, each defaulting to `concurrency`
 * (default 4).
 *
 * `queueRateLimit` caps the steps started from the engine's queue per period,
 * shared through Postgres by every engine on the queue. The schedule loop
 * also fires due debounced starts and queued singleton starts.
 *
 * The timer, schedule, janitor, compactor, retention and partition loops run on one engine per
 * queue and schema, elected through a session advisory lock
 * (`leaderElection`, default true; see `startLeaderElection`). Every engine
 * tries to take the lock once per `leaderLeaseMs` (default 1000), so a
 * killed leader is replaced within two lease periods. `isLeader` tells
 * whether this engine runs them.
 *
 * `wakeups` (default false) listens for the notification the `tasks`
 * insert trigger sends when the producing session has `dee.notify_wakeups`
 * on (`createPool({ notifyWakeups: true })`), and polls at once instead of
 * waiting out the empty-poll backoff; a decision that recorded events also
 * wakes this engine's step pool directly. Polling stays the fallback.
 *
 * The election and the listener each hold one dedicated session outside
 * the pool, opened with the pool's settings or at `sessionConnectionString`,
 * which must reach Postgres without a transaction-mode pooler in between.
 *
 * `manual` (default false) is for tests: the engine starts no poll loop and
 * schedules no background pass, so tasks run only on `Engine.poll` and loop
 * passes only on `Engine.tick`. The first passes the timer, schedule,
 * partition and heartbeat loops take at start still run; a tick queues
 * behind them.
 *
 * `clock` (tests only) replaces time everywhere, the database's included.
 * `hostClock` (default the system clock) is this host's own view of time:
 * it is what `ctx.now()` reads and what a decision measures from. It is
 * ignored when `clock` is given.
 */
export interface EngineOptions {
  readonly pool: Pool;
  /**
   * The codec of every user payload the engine writes and reads, for example
   * `createEncryptionCodec`. Defaults to storing payloads as they are.
   */
  readonly payloadCodec?: PayloadCodec;
  readonly queueName?: string;
  readonly workflows: readonly AnyWorkflowDefinition[];
  readonly steps: readonly AnyStepDefinition[];
  readonly buildId?: string;
  readonly maxCachedRuns?: number;
  readonly stickyTimeoutMs?: number;
  readonly concurrency?: number;
  readonly workflowConcurrency?: number;
  readonly stepConcurrency?: number;
  /**
   * Caps the steps started from the engine's queue per period (see `RateLimitRule`).
   *
   * @experimental
   */
  readonly queueRateLimit?: RateLimitRule;
  readonly pollIntervalMs?: number;
  readonly visibilityTimeoutMs?: number;
  readonly loopIntervalMs?: number;
  readonly stalledRunGraceMs?: number;
  readonly waitingRunSweepEvery?: number;
  readonly shutdownTimeoutMs?: number;
  readonly nackBackoff?: NackBackoff;
  readonly maxHandlerAttempts?: number;
  readonly poisonThreshold?: number;
  readonly stickyRouting?: boolean;
  /**
   * The flow control features the engine's dequeue serves (see
   * `DequeueFeatures`); each defaults to on. A feature left off costs the
   * dequeue none of its joins. `stickiness` follows `stickyRouting` when only
   * one of them is given, and the two must agree when both are.
   *
   * @experimental
   */
  readonly dequeueFeatures?: Partial<DequeueFeatures>;
  readonly workerHeartbeatMs?: number;
  readonly compaction?: CompactionOptions;
  readonly retention?: EngineRetentionOptions | false;
  readonly partitions?: EnginePartitionOptions | false;
  /**
   * Whether the engine also runs batch operations (the built-in
   * `BATCH_WORKFLOW_TYPE` workflow and its steps, see
   * `createBatchOperationDefinitions`). Defaults to `true`.
   *
   * @experimental
   */
  readonly batchOperations?: boolean;
  readonly leaderElection?: boolean;
  readonly leaderLeaseMs?: number;
  readonly wakeups?: boolean;
  readonly sessionConnectionString?: string;
  readonly manual?: boolean;
  readonly clock?: ClockSource;
  readonly hostClock?: ClockSource;
  readonly random?: RandomSource;
  readonly tracing?: Tracing;
  readonly onDecision?: (decision: DecisionReport) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * The retention schedule of `EngineOptions.retention`. Every field is
 * optional; see `RetentionSweeperOptions` for `finishedTaskGraceMs`,
 * `closedRunRetentionMs` and `batchSize`.
 */
export interface EngineRetentionOptions {
  readonly intervalMs?: number;
  readonly finishedTaskGraceMs?: number;
  readonly closedRunRetentionMs?: number;
  readonly batchSize?: number;
}

/**
 * The partition maintenance of `EngineOptions.partitions`. Every field is
 * optional; see `PartitionMaintainerOptions` for `aheadDays`, `settleMs`
 * and `archive`. `archiveDirectory` is a shorthand for
 * `archive: createDirectoryArchive(archiveDirectory)`.
 */
export interface EnginePartitionOptions {
  readonly intervalMs?: number;
  readonly aheadDays?: number;
  readonly settleMs?: number;
  readonly archive?: RunEventArchive;
  readonly archiveDirectory?: string;
}

/**
 * The history compactor schedule of `EngineOptions.compaction`.
 */
export interface CompactionOptions {
  readonly intervalMs: number;
  readonly policy: RetentionPolicy;
  readonly batchSize?: number;
}

/**
 * How many workflow decisions of an engine advanced a cached session
 * (`cache`) and how many replayed the history (`replay`).
 */
export interface DecisionTotals {
  readonly cache: number;
  readonly replay: number;
}

/**
 * The background loops of an engine that `Engine.tick` drives. `heartbeat`
 * runs on every engine with sticky routing; the others run on the elected
 * engine only.
 */
export type EngineLoopName =
  "timer" | "schedule" | "janitor" | "compactor" | "retention" | "partitions" | "heartbeat";

/**
 * A running engine: a decision pool and a step pool on one queue, plus the
 * timer, schedule and janitor loops.
 * `workerId` is the identity stamped on its leases and sticky claims.
 */
export interface Engine {
  readonly queueName: string;
  readonly workerId: string;
  readonly schedules: ScheduleManager;
  readonly metrics: EngineMetrics;
  readonly recovery: RecoveryMetrics;
  /** Whether this engine runs the queue's timer, schedule, janitor, compactor and retention loops. */
  readonly isLeader: boolean;
  decisionTotals(): DecisionTotals;
  /**
   * Runs one pass of the named background loop now, after the pass in
   * progress, and resolves once it finished: `true` when it ran, `false`
   * when this engine does not run that loop (it is not the leader, the loop
   * is turned off, or the engine stopped). Tests drive the loops with it
   * instead of waiting for their interval.
   */
  tick(loop: EngineLoopName): Promise<boolean>;
  /**
   * Polls the decision pool once and then the step pool once (see
   * `Worker.pollOnce`), and resolves with the number of tasks run once each
   * of them settled.
   */
  poll(): Promise<number>;
  /** Stops the loops, then drains the worker. */
  stop(): Promise<StopResult>;
}

interface BackgroundLoops {
  readonly timer: TimerLoop;
  readonly schedule: ScheduleLoop;
  readonly janitor: JanitorLoop;
  readonly compactor: CompactorLoop | undefined;
  readonly retention: RetentionLoop | undefined;
  readonly partitions: PartitionLoop | undefined;
}

const manualTimers: Timers = {
  setTimeout: (): undefined => undefined,
  clearTimeout: (): void => undefined,
};

/**
 * The queue `startEngine` serves when `queueName` is not given.
 */
export const DEFAULT_QUEUE_NAME = "default";

function resolveStickyRouting(options: EngineOptions): boolean {
  const stickiness = options.dequeueFeatures?.stickiness;
  if (
    options.stickyRouting !== undefined &&
    stickiness !== undefined &&
    options.stickyRouting !== stickiness
  ) {
    throw new RangeError(
      `stickyRouting (${String(options.stickyRouting)}) and dequeueFeatures.stickiness (${String(stickiness)}) disagree`,
    );
  }
  return options.stickyRouting ?? stickiness ?? true;
}

/**
 * Starts everything a process needs to run workflows: a worker that decides
 * workflow tasks and runs steps (see `createEngineTaskHandler`), the timer
 * loop that fires due durable timers, the schedule loop that starts cron
 * runs and the janitor loop that reclaims expired leases and recovers
 * stalled runs.
 */
export function startEngine(options: EngineOptions): Engine {
  const queueName = options.queueName ?? DEFAULT_QUEUE_NAME;
  const loopIntervalMs = options.loopIntervalMs ?? 1000;
  const onError = options.onError ?? ((): void => undefined);
  const timersOption = options.manual === true ? { timers: manualTimers } : {};
  const clockOption = options.clock === undefined ? {} : { clock: options.clock };
  const poisonOption =
    options.poisonThreshold === undefined ? {} : { poisonThreshold: options.poisonThreshold };
  const identity = createWorkerIdentity({ version: options.buildId ?? "dev" });
  const stickyRouting = resolveStickyRouting(options);
  const router = stickyRouting ? createStickyRouter(options.pool, clockOption) : undefined;
  const totals = { cache: 0, replay: 0 };
  const queue = createTaskQueue(options.pool, {
    ...clockOption,
    ...poisonOption,
    features: { ...options.dequeueFeatures, stickiness: stickyRouting },
  });
  const schedules = createScheduleManager(options.pool, {
    queueName,
    ...clockOption,
    ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
  });
  const batch =
    options.batchOperations === false
      ? undefined
      : createBatchOperationDefinitions(createBatchOperationRunner(options.pool, clockOption));
  const handler = createEngineTaskHandler({
    pool: options.pool,
    queue,
    queueName,
    workflows: batch === undefined ? options.workflows : [...options.workflows, batch.workflow],
    steps: batch === undefined ? options.steps : [...options.steps, ...batch.steps],
    ...clockOption,
    ...(options.hostClock === undefined ? {} : { hostClock: options.hostClock }),
    ...(options.payloadCodec === undefined ? {} : { payloadCodec: options.payloadCodec }),
    ...(options.random === undefined ? {} : { random: options.random }),
    ...(options.buildId === undefined ? {} : { buildId: options.buildId }),
    ...(options.maxCachedRuns === undefined ? {} : { maxCachedRuns: options.maxCachedRuns }),
    ...(options.stickyTimeoutMs === undefined ? {} : { stickyTimeoutMs: options.stickyTimeoutMs }),
    ...(options.tracing === undefined ? {} : { tracing: options.tracing }),
    ...(options.queueRateLimit === undefined ? {} : { queueRateLimit: options.queueRateLimit }),
    ...(router === undefined ? {} : { router, workerId: identity.id }),
    onDecision: (decision) => {
      if (decision.source === "cache") {
        totals.cache += 1;
      } else if (decision.source === "replay") {
        totals.replay += 1;
      }
      if (options.wakeups === true && decision.recordedEvents > 0) {
        stepPool.wake();
      }
      options.onDecision?.(decision);
    },
    onError,
  });
  const janitor = createJanitor(options.pool, { ...clockOption, ...poisonOption });
  const metrics = createEngineMetrics(options.pool, {
    recovery: janitor.metrics,
    queues: [queueName],
    leader: { queue: queueName, isLeader: () => election?.isLeader ?? true },
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  const concurrency = options.concurrency ?? 4;
  const createPool = (taskType: TaskType, poolConcurrency: number): Worker =>
    createWorker({
      queue,
      queueName,
      handler,
      taskTypes: [taskType],
      concurrency: poolConcurrency,
      pollIntervalMs: options.pollIntervalMs ?? 50,
      maxPollIntervalMs: 500,
      visibilityTimeoutMs: options.visibilityTimeoutMs ?? 30_000,
      shutdownTimeoutMs: options.shutdownTimeoutMs ?? 10_000,
      nackBackoff: options.nackBackoff ?? { initialMs: 250, maxMs: 30_000 },
      maxHandlerAttempts: options.maxHandlerAttempts ?? 8,
      identity,
      stickyRouting,
      onTaskSettled: (settled) => {
        metrics.observeTaskLatency(settled.task.queueName, settled.outcome, settled.latencySeconds);
      },
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      onError,
    });
  const stepPool = createPool("STEP_TASK", options.stepConcurrency ?? concurrency);
  const decisionPool = createPool("WORKFLOW_TASK", options.workflowConcurrency ?? concurrency);
  const workers: readonly Worker[] = [decisionPool, stepPool];
  const timerScheduler = createTimerScheduler(options.pool, { queueName, ...clockOption });
  const pendingStarts = createPendingStartFirer(options.pool, clockOption);
  const compactor =
    options.compaction === undefined
      ? undefined
      : createHistoryCompactor(options.pool, {
          clock: options.clock ?? systemClock,
          policy: options.compaction.policy,
        });
  const retention = options.retention === false ? undefined : (options.retention ?? {});
  const sweeper =
    retention === undefined
      ? undefined
      : createRetentionSweeper(options.pool, {
          ...clockOption,
          ...(retention.finishedTaskGraceMs === undefined
            ? {}
            : { finishedTaskGraceMs: retention.finishedTaskGraceMs }),
          ...(retention.closedRunRetentionMs === undefined
            ? {}
            : { closedRunRetentionMs: retention.closedRunRetentionMs }),
          ...(retention.batchSize === undefined ? {} : { batchSize: retention.batchSize }),
        });
  const partitions = options.partitions === false ? undefined : (options.partitions ?? {});
  const archive =
    partitions?.archive ??
    (partitions?.archiveDirectory === undefined
      ? undefined
      : createDirectoryArchive(partitions.archiveDirectory));
  const maintainer =
    partitions === undefined
      ? undefined
      : createPartitionMaintainer(options.pool, {
          ...clockOption,
          ...(partitions.aheadDays === undefined ? {} : { aheadDays: partitions.aheadDays }),
          ...(partitions.settleMs === undefined ? {} : { settleMs: partitions.settleMs }),
          ...(archive === undefined ? {} : { archive }),
        });
  let running: BackgroundLoops | undefined;
  const startLoops = (): void => {
    running ??= {
      timer: startTimerLoop({
        scheduler: timerScheduler,
        intervalMs: loopIntervalMs,
        ...timersOption,
        onError,
      }),
      schedule: startScheduleLoop({
        manager: schedules,
        pendingStarts,
        intervalMs: loopIntervalMs,
        ...timersOption,
        onError,
      }),
      janitor: startJanitorLoop({
        janitor,
        intervalMs: loopIntervalMs,
        stalledRuns: { queueName, graceMs: options.stalledRunGraceMs ?? 60_000 },
        waitingRuns: {
          queueName,
          graceMs: options.stalledRunGraceMs ?? 60_000,
          everySweeps: options.waitingRunSweepEvery ?? DEFAULT_WAITING_RUN_SWEEP_EVERY,
        },
        ...timersOption,
        onError,
      }),
      compactor:
        compactor === undefined || options.compaction === undefined
          ? undefined
          : startCompactorLoop({
              compactor,
              intervalMs: options.compaction.intervalMs,
              ...(options.compaction.batchSize === undefined
                ? {}
                : { batchSize: options.compaction.batchSize }),
              ...timersOption,
              onError,
            }),
      retention:
        sweeper === undefined
          ? undefined
          : startRetentionLoop({
              sweeper,
              intervalMs: retention?.intervalMs ?? loopIntervalMs,
              ...timersOption,
              onError,
            }),
      partitions:
        maintainer === undefined
          ? undefined
          : startPartitionLoop({
              maintainer,
              intervalMs: partitions?.intervalMs ?? DEFAULT_PARTITION_INTERVAL_MS,
              ...timersOption,
              onError,
            }),
    };
  };
  const stopLoops = async (): Promise<void> => {
    const loops = running;
    running = undefined;
    if (loops === undefined) {
      return;
    }
    await Promise.all([
      loops.timer.stop(),
      loops.schedule.stop(),
      loops.janitor.stop(),
      loops.compactor?.stop(),
      loops.retention?.stop(),
      loops.partitions?.stop(),
    ]);
  };
  const connect = createSessionConnector(
    options.pool,
    options.sessionConnectionString === undefined
      ? {}
      : { connectionString: options.sessionConnectionString },
  );
  const election: LeaderElection | undefined =
    options.leaderElection === false
      ? undefined
      : startLeaderElection({
          connect,
          key: queueName,
          ...(options.leaderLeaseMs === undefined ? {} : { leasePeriodMs: options.leaderLeaseMs }),
          onElected: startLoops,
          onDeposed: stopLoops,
          onError,
        });
  if (election === undefined) {
    startLoops();
  }
  const listener: WakeupListener | undefined =
    options.wakeups === true
      ? startWakeupListener({
          connect,
          queueName,
          onWake: () => {
            workers.forEach((worker) => {
              worker.wake();
            });
          },
          onError,
        })
      : undefined;
  const heartbeat: WorkerHeartbeatLoop | undefined = stickyRouting
    ? startWorkerHeartbeatLoop({
        heartbeats: createWorkerHeartbeats(options.pool, clockOption),
        workerId: identity.id,
        intervalMs: options.workerHeartbeatMs ?? DEFAULT_WORKER_HEARTBEAT_MS,
        ...timersOption,
        onError,
      })
    : undefined;
  if (options.manual !== true) {
    workers.forEach((worker) => {
      worker.start();
    });
  }

  return {
    queueName,
    workerId: identity.id,
    schedules,
    metrics,
    recovery: janitor.metrics,
    get isLeader(): boolean {
      return election === undefined ? true : election.isLeader;
    },
    decisionTotals: () => ({ ...totals }),
    async tick(loop: EngineLoopName): Promise<boolean> {
      const target = loop === "heartbeat" ? heartbeat : running?.[loop];
      return (await target?.runOnce()) ?? false;
    },
    async poll(): Promise<number> {
      const decisions = await decisionPool.pollOnce();
      return decisions + (await stepPool.pollOnce());
    },
    async stop(): Promise<StopResult> {
      await Promise.all([election?.stop(), listener?.stop()]);
      await stopLoops();
      const results = await Promise.all(workers.map((worker) => worker.stop()));
      const result: StopResult = {
        completed: results.reduce((total, entry) => total + entry.completed, 0),
        dropped: results.reduce((total, entry) => total + entry.dropped, 0),
      };
      await heartbeat?.stop();
      if (router !== undefined) {
        await router.releaseWorker(identity.id).catch(onError);
      }
      return result;
    },
  };
}
