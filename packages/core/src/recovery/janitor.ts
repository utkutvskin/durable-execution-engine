import type { Pool, PoolClient } from "pg";
import { systemClock, type ClockSource } from "../workflow/sources.ts";
import { createRecoveryMetrics, type RecoveryMetrics } from "./metrics.ts";
import { rollbackQuietly, withTransaction } from "../db/transaction.ts";
import {
  enqueueWorkflowTaskOnClient,
  requeueTaskOnClient,
} from "../queue/workflow-task-enqueue.ts";
import { createWorkerHeartbeats, type ReleasedWorkerClaims } from "../sticky/worker-heartbeats.ts";

/**
 * A task whose lease expired without an ack, nack or heartbeat, and that the
 * janitor made deliverable again. `leasedBy` and `leasedByVersion` identify
 * the worker that held it.
 */
export interface ReclaimedTask {
  readonly taskId: string;
  readonly runId: string;
  readonly queueName: string;
  readonly attempts: number;
  readonly leasedBy: string | null;
  readonly leasedByVersion: string | null;
  readonly quarantined: boolean;
}

/**
 * A task the janitor stopped redelivering because it kept losing its lease.
 */
export interface QuarantinedTask {
  readonly taskId: string;
  readonly namespaceId: string;
  readonly runId: string;
  readonly queueName: string;
  readonly taskType: string;
  readonly reclaimCount: number;
  readonly quarantinedAt: Date;
  readonly reason: string;
}

/**
 * A `RUNNING` run with no open task and no pending timer: nothing is going to
 * move it forward.
 */
export interface StalledRun {
  readonly runId: string;
  readonly namespaceId: string;
  readonly workflowType: string;
}

/**
 * Options for `Janitor.findStalledRuns` and `Janitor.recoverStalledRuns`. A
 * run counts as stalled only after its last event is `graceMs` old, so a
 * run between two tasks is not mistaken for a lost one. A run marked as
 * waiting (see `markRunWaiting`) is never stalled, and a run recovered before
 * waits `graceMs` doubled for every earlier recovery, up to
 * `MAX_RECOVERY_BACKOFF_MS`, until a decision records progress.
 */
export interface StalledRunOptions {
  readonly graceMs: number;
  readonly queueName: string;
}

/**
 * Options for `Janitor.recoverStalledRuns`. Only runs of `queueName` are
 * recovered, and each replacement `WORKFLOW_TASK` goes to that queue.
 */
export type RecoverStalledRunsOptions = StalledRunOptions;

/**
 * Options for `Janitor.recoverWaitingRuns`. Only runs of `queueName` are
 * looked at, and a run qualifies only once its newest event is `graceMs` old,
 * so a writer that appends an event and enqueues the run's workflow task in
 * two steps is not raced.
 */
export interface RecoverWaitingRunsOptions {
  readonly graceMs: number;
  readonly queueName: string;
}

/**
 * What one `Janitor.sweep` did. `releasedClaims` lists the workers whose
 * heartbeat expired and whose sticky claims the sweep released, and `healed`
 * the waiting runs that got back a lost workflow task (only when the sweep
 * was given `waitingRuns`).
 */
export interface SweepReport {
  readonly reclaimed: readonly ReclaimedTask[];
  readonly stalled: readonly StalledRun[];
  readonly recovered: readonly StalledRun[];
  readonly releasedClaims: readonly ReleasedWorkerClaims[];
  readonly healed: readonly StalledRun[];
}

/**
 * Repairs the state a crashed worker leaves behind.
 */
export interface Janitor {
  /**
   * Returns every `LEASED` task whose visibility timeout has passed to
   * `PENDING`, clears its lease and counts the reclaim. A worker that is
   * merely slow loses the lease too, which is safe: its late ack is rejected
   * and result recording is idempotent. A task reclaimed `poisonThreshold`
   * times is quarantined instead: it is never delivered again, so a task that
   * keeps killing its worker cannot starve the queue.
   */
  reclaimOrphanedLeases(): Promise<ReclaimedTask[]>;

  /** Lists the quarantined tasks, oldest first, optionally of one namespace. */
  listQuarantined(namespaceId?: string): Promise<QuarantinedTask[]>;

  /**
   * Puts a quarantined task back into the queue with a fresh reclaim budget.
   * Resolves `false` when the task is not quarantined, or belongs to another
   * namespace than `namespaceId` when one is given. A workflow task whose
   * run already has a pending workflow task is merged into it by the
   * pending task trigger, so the run gets one decision.
   */
  releaseQuarantined(taskId: string, namespaceId?: string): Promise<boolean>;

  /** Lists the stalled runs without changing anything. */
  findStalledRuns(options: StalledRunOptions): Promise<StalledRun[]>;

  /**
   * Enqueues one `WORKFLOW_TASK` for each stalled run so a worker replays it.
   * Concurrent calls cannot enqueue twice for the same run. It locks the
   * stalled runs in id order and skips a run another transaction holds,
   * which is busy and so not stalled (ADR-0072). Resolves with the runs that
   * got a task.
   */
  recoverStalledRuns(options: RecoverStalledRunsOptions): Promise<StalledRun[]>;

  /**
   * Heals a lost enqueue on a waiting run. The stalled run recovery skips a
   * run marked waiting, because whoever ends the wait enqueues a workflow
   * task; when that enqueue is lost, the run waits forever. This finds the
   * `RUNNING` runs of `queueName` that are marked waiting, have no pending,
   * leased or quarantined workflow task, and have an event newer than the
   * last one a recorded decision saw, and enqueues one `WORKFLOW_TASK` for
   * each (reason `waiting_run_recovery`). The decision that follows records
   * the newer event as seen, so a run is healed once per lost enqueue. Like
   * `recoverStalledRuns` it locks the runs in id order and skips a run
   * another transaction holds (ADR-0072). The scan reads every waiting run,
   * so it is meant to run far less often than the other sweeps.
   */
  recoverWaitingRuns(options: RecoverWaitingRunsOptions): Promise<StalledRun[]>;

  /**
   * Releases the sticky claims of every worker whose heartbeat expired (see
   * `WorkerHeartbeats.releaseExpired`), so the runs of a crashed worker go to
   * any live worker on their next workflow task.
   */
  releaseDeadWorkerClaims(): Promise<ReleasedWorkerClaims[]>;

  /**
   * One janitor pass: releases the claims of dead workers, reclaims orphaned
   * leases, recovers stalled runs when `stalledRuns` is given and heals
   * waiting runs when `waitingRuns` is given. Updates the metrics.
   */
  sweep(
    stalledRuns?: RecoverStalledRunsOptions,
    waitingRuns?: RecoverWaitingRunsOptions,
  ): Promise<SweepReport>;

  readonly metrics: RecoveryMetrics;
}

/**
 * Options for `createJanitor`. Without `clock`, lease expiry and the stalled
 * run grace period use the database's time. A `clock` replaces it, so tests
 * move time without waiting.
 */
export interface JanitorOptions {
  readonly clock?: ClockSource;
  readonly metrics?: RecoveryMetrics;
  readonly poisonThreshold?: number;
}

/**
 * The number of lease losses after which a task is quarantined.
 */
export const DEFAULT_POISON_THRESHOLD = 3;

interface QuarantineRow {
  id: string;
  namespace_id: string;
  run_id: string;
  queue_name: string;
  task_type: string;
  reclaim_count: number;
  quarantined_at: Date;
  quarantine_reason: string;
}

interface ReclaimRow {
  id: string;
  run_id: string;
  queue_name: string;
  attempts: number;
  leased_by: string | null;
  leased_by_version: string | null;
  state: string;
  lease_token: string | null;
}

interface StalledRow {
  run_id: string;
  namespace_id: string;
  workflow_type: string;
  queue_name: string;
}

const STALLED_RUNS_LOCK_KEY = 7_201_201;

/**
 * The longest wait between two stalled run recoveries of the same run.
 */
export const MAX_RECOVERY_BACKOFF_MS = 3_600_000;

const DB_NOW = "coalesce($1::timestamptz, now())";

const EXPIRED_LEASE_PREDICATE = `t.state = 'LEASED' and t.visible_at <= ${DB_NOW}
  and (t.lease_extended_until is null or t.lease_extended_until <= ${DB_NOW})`;

const STALLED_PREDICATE = `
  r.status = 'RUNNING'
  and r.queue_name = $3
  and r.waiting_on is null
  and (r.last_recovered_at is null
       or r.last_recovered_at + least($2 * power(2, least(r.recovery_count, 20)), ${String(MAX_RECOVERY_BACKOFF_MS)})
          * interval '1 millisecond' <= ${DB_NOW})
  and coalesce((select max(e.created_at) from run_events e
                 where e.run_id = r.id and e.run_created_at = r.created_at), r.created_at)
      <= ${DB_NOW} - $2 * interval '1 millisecond'
  and not exists (
    select 1 from tasks t where t.run_id = r.id and t.state in ('PENDING', 'LEASED', 'QUARANTINED')
  )
  and not exists (
    select 1 from timers m where m.run_id = r.id and m.state = 'PENDING'
  )`;

const UNDECIDED_WAITING_PREDICATE = `
  r.status = 'RUNNING'
  and r.queue_name = $3
  and r.waiting_on is not null
  and not exists (
    select 1 from tasks t
    where t.run_id = r.id and t.task_type = 'WORKFLOW_TASK'
      and t.state in ('PENDING', 'LEASED', 'QUARANTINED')
  )
  and newest.sequence_number > coalesce((
    select max(w.last_sequence_number) from workflow_task_results w where w.run_id = r.id
  ), 0)
  and newest.created_at <= ${DB_NOW} - $2 * interval '1 millisecond'`;

const NEWEST_EVENT_JOIN = `cross join lateral (
  select e.sequence_number, e.created_at from run_events e
  where e.run_id = r.id and e.run_created_at = r.created_at
  order by e.sequence_number desc
  limit 1
) newest`;

async function enqueueRecoveryTasks(
  client: PoolClient,
  runs: readonly StalledRow[],
  reason: string,
  now: Date | null,
): Promise<void> {
  for (const run of runs) {
    await enqueueWorkflowTaskOnClient(client, {
      namespaceId: run.namespace_id,
      runId: run.run_id,
      queueName: run.queue_name,
      payload: { reason },
      visibleAt: now,
    });
  }
}

function toStalledRun(row: StalledRow): StalledRun {
  return { runId: row.run_id, namespaceId: row.namespace_id, workflowType: row.workflow_type };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
}

/**
 * Creates a `Janitor` over `pool`.
 */
export function createJanitor(pool: Pool, options: JanitorOptions = {}): Janitor {
  const clock = options.clock ?? systemClock;
  const instant = (): Date | null => options.clock?.now() ?? null;
  const metrics = options.metrics ?? createRecoveryMetrics();
  const poisonThreshold = options.poisonThreshold ?? DEFAULT_POISON_THRESHOLD;
  const heartbeats = createWorkerHeartbeats(
    pool,
    options.clock === undefined ? {} : { clock: options.clock },
  );
  if (!Number.isInteger(poisonThreshold) || poisonThreshold <= 0) {
    throw new RangeError(
      `poisonThreshold must be a positive integer, got ${String(poisonThreshold)}`,
    );
  }

  async function reclaimOrphanedLeases(): Promise<ReclaimedTask[]> {
    const now = instant();
    const result = await withTransaction(pool, async (client) => {
      const runs = await client.query<{ id: string }>(
        `select r.id from workflow_runs r
         where r.id in (select t.run_id from tasks t where ${EXPIRED_LEASE_PREDICATE})
         order by r.id
         for no key update skip locked`,
        [now],
      );
      const counted = await client.query<ReclaimRow>(
        `with expired as (
           select id, leased_by, leased_by_version from tasks t
           where ${EXPIRED_LEASE_PREDICATE} and t.run_id = any($3::uuid[])
           order by t.id
           for update skip locked
         )
         update tasks
         set state = case when tasks.reclaim_count + 1 >= $2 then 'QUARANTINED' else tasks.state end,
             lease_token = case when tasks.reclaim_count + 1 >= $2 then null else tasks.lease_token end,
             leased_by = case when tasks.reclaim_count + 1 >= $2 then null else tasks.leased_by end,
             leased_by_version = case when tasks.reclaim_count + 1 >= $2 then null
               else tasks.leased_by_version end,
             leased_at = null, reclaim_count = tasks.reclaim_count + 1,
             quarantined_at = case when tasks.reclaim_count + 1 >= $2 then ${DB_NOW} end,
             quarantine_reason = case when tasks.reclaim_count + 1 >= $2
               then 'lease lost ' || (tasks.reclaim_count + 1)::text || ' times' end,
             visible_at = ${DB_NOW}, lease_extended_until = null, updated_at = ${DB_NOW}
         from expired
         where tasks.id = expired.id
         returning tasks.id, tasks.run_id, tasks.queue_name, tasks.attempts, tasks.state,
                   tasks.lease_token, expired.leased_by, expired.leased_by_version`,
        [now, poisonThreshold, runs.rows.map((run) => run.id)],
      );
      const requeued = counted.rows
        .filter((row) => row.state !== "QUARANTINED")
        .sort((left, right) => left.id.localeCompare(right.id));
      for (const row of requeued) {
        await requeueTaskOnClient(client, {
          taskId: row.id,
          fromState: "LEASED",
          leaseToken: row.lease_token,
          at: now,
        });
      }
      return counted;
    });
    const reclaimed = result.rows.map((row): ReclaimedTask => ({
      taskId: row.id,
      runId: row.run_id,
      queueName: row.queue_name,
      attempts: row.attempts,
      leasedBy: row.leased_by,
      leasedByVersion: row.leased_by_version,
      quarantined: row.state === "QUARANTINED",
    }));
    reclaimed.forEach((task) => {
      metrics.recordReclaimed(task.leasedBy);
    });
    metrics.recordQuarantined(reclaimed.filter((task) => task.quarantined).length);
    return reclaimed;
  }

  async function listQuarantined(namespaceId?: string): Promise<QuarantinedTask[]> {
    const result = await pool.query<QuarantineRow>(
      `select id, namespace_id, run_id, queue_name, task_type, reclaim_count,
              quarantined_at, quarantine_reason
       from tasks
       where state = 'QUARANTINED' and ($1::uuid is null or namespace_id = $1)
       order by quarantined_at, id`,
      [namespaceId ?? null],
    );
    return result.rows.map((row) => ({
      taskId: row.id,
      namespaceId: row.namespace_id,
      runId: row.run_id,
      queueName: row.queue_name,
      taskType: row.task_type,
      reclaimCount: row.reclaim_count,
      quarantinedAt: row.quarantined_at,
      reason: row.quarantine_reason,
    }));
  }

  async function releaseQuarantined(taskId: string, namespaceId?: string): Promise<boolean> {
    if (!UUID_PATTERN.test(taskId)) {
      return false;
    }
    const owned = await pool.query(
      "select 1 from tasks where id = $1 and state = 'QUARANTINED' and ($2::uuid is null or namespace_id = $2)",
      [taskId, namespaceId ?? null],
    );
    if (owned.rowCount !== 1) {
      return false;
    }
    return requeueTaskOnClient(pool, {
      taskId,
      fromState: "QUARANTINED",
      leaseToken: null,
      at: instant(),
    });
  }

  async function findStalledRuns(stalledOptions: StalledRunOptions): Promise<StalledRun[]> {
    assertNonNegativeInteger("graceMs", stalledOptions.graceMs);
    const result = await pool.query<StalledRow>(
      `select r.id as run_id, r.namespace_id, r.workflow_type
       from workflow_runs r
       where ${STALLED_PREDICATE}
       order by r.created_at, r.id`,
      [instant(), stalledOptions.graceMs, stalledOptions.queueName],
    );
    return result.rows.map(toStalledRun);
  }

  async function recoverStalledRuns(
    recoverOptions: RecoverStalledRunsOptions,
  ): Promise<StalledRun[]> {
    assertNonNegativeInteger("graceMs", recoverOptions.graceMs);
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query("begin");
      const lock = await client.query<{ locked: boolean }>(
        "select pg_try_advisory_xact_lock(hashtext(current_schema()), $1) as locked",
        [STALLED_RUNS_LOCK_KEY],
      );
      if (lock.rows[0]?.locked !== true) {
        await client.query("rollback");
        return [];
      }
      const now = instant();
      const result = await client.query<StalledRow>(
        `with stalled as (
           select r.id, r.namespace_id, r.workflow_type, r.queue_name
           from workflow_runs r
           where ${STALLED_PREDICATE}
           order by r.id
           for no key update of r skip locked
         ),
         bumped as (
           update workflow_runs
           set recovery_count = workflow_runs.recovery_count + 1, last_recovered_at = ${DB_NOW}
           from stalled
           where workflow_runs.id = stalled.id
           returning workflow_runs.id
         )
         select stalled.id as run_id, stalled.namespace_id, stalled.workflow_type, stalled.queue_name
         from stalled
         join bumped on bumped.id = stalled.id
         order by stalled.id`,
        [now, recoverOptions.graceMs, recoverOptions.queueName],
      );
      await enqueueRecoveryTasks(client, result.rows, "stalled_run_recovery", now);
      await client.query("commit");
      return result.rows.map(toStalledRun);
    } catch (error) {
      broken = !(await rollbackQuietly(client));
      throw error;
    } finally {
      client.release(broken);
    }
  }

  async function recoverWaitingRuns(
    waitingOptions: RecoverWaitingRunsOptions,
  ): Promise<StalledRun[]> {
    assertNonNegativeInteger("graceMs", waitingOptions.graceMs);
    const now = instant();
    return withTransaction(pool, async (client) => {
      const result = await client.query<StalledRow>(
        `with waiting as (
           select r.id, r.namespace_id, r.workflow_type, r.queue_name
           from workflow_runs r ${NEWEST_EVENT_JOIN}
           where ${UNDECIDED_WAITING_PREDICATE}
           order by r.id
           for no key update of r skip locked
         )
         select waiting.id as run_id, waiting.namespace_id, waiting.workflow_type, waiting.queue_name
         from waiting
         order by waiting.id`,
        [now, waitingOptions.graceMs, waitingOptions.queueName],
      );
      await enqueueRecoveryTasks(client, result.rows, "waiting_run_recovery", now);
      return result.rows.map(toStalledRun);
    });
  }

  return {
    metrics,
    reclaimOrphanedLeases,
    recoverWaitingRuns,
    listQuarantined,
    releaseQuarantined,
    findStalledRuns,
    recoverStalledRuns,

    releaseDeadWorkerClaims: () => heartbeats.releaseExpired(),

    async sweep(
      stalledRuns?: RecoverStalledRunsOptions,
      waitingRuns?: RecoverWaitingRunsOptions,
    ): Promise<SweepReport> {
      const releasedClaims = await heartbeats.releaseExpired();
      const reclaimed = await reclaimOrphanedLeases();
      let stalled: StalledRun[] = [];
      let recovered: StalledRun[] = [];
      if (stalledRuns !== undefined) {
        stalled = await findStalledRuns(stalledRuns);
        recovered = await recoverStalledRuns(stalledRuns);
        metrics.recordStalledDetected(stalled.length);
        metrics.recordStalledRecovered(recovered.length);
      }
      const healed = waitingRuns === undefined ? [] : await recoverWaitingRuns(waitingRuns);
      metrics.recordSweep(clock.now());
      return { reclaimed, stalled, recovered, releasedClaims, healed };
    },
  };
}
