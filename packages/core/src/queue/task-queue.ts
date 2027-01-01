import type { Pool } from "pg";
import { DEFAULT_POISON_THRESHOLD } from "../recovery/janitor.ts";
import type { ClockSource } from "../workflow/sources.ts";
import {
  ALL_DEQUEUE_FEATURES,
  buildDequeueStatement,
  readHeldBack,
  type DequeueFeatures,
} from "./dequeue-statement.ts";
import { enqueueWorkflowTaskOnClient, requeueTaskOnClient } from "./workflow-task-enqueue.ts";

/**
 * The kinds of work a queue carries: a `WORKFLOW_TASK` asks a worker to run
 * a decision, a `STEP_TASK` asks it to execute a step.
 */
export const TASK_TYPES = ["WORKFLOW_TASK", "STEP_TASK"] as const;

/**
 * One of the values of `TASK_TYPES`.
 */
export type TaskType = (typeof TASK_TYPES)[number];

/**
 * A task as handed to a consumer. `leaseToken` identifies this particular
 * delivery: `ack`, `nack` and `extend` only act while it is still the
 * task's current lease. `attempts` counts every delivery of the task, this one
 * included, and `reclaims` those whose lease ran out before they settled.
 */
export interface LeasedTask {
  readonly id: string;
  readonly namespaceId: string;
  readonly runId: string;
  readonly queueName: string;
  readonly taskType: TaskType;
  readonly payload: unknown;
  readonly attempts: number;
  readonly reclaims: number;
  readonly leaseToken: string;
  readonly visibleAt: Date;
  readonly priority: number;
  readonly concurrencyKey: string | null;
  readonly stepConcurrencyKey: string | null;
}

/**
 * What `TaskQueue.enqueue` needs to create a task. `delayMs` postpones the
 * first delivery.
 */
export interface EnqueueInput {
  readonly namespaceId: string;
  readonly runId: string;
  readonly queueName: string;
  readonly taskType: TaskType;
  readonly payload?: unknown;
  readonly delayMs?: number;
}

/**
 * Options for `TaskQueue.dequeue`. A dequeued task stays invisible to other
 * consumers for `visibilityTimeoutMs`; if it is neither acked nor nacked by
 * then, it becomes deliverable again. `limit` defaults to 1. `workerId` and
 * `workerVersion` are stamped on every task the call leases, so a reclaim
 * can tell which worker an orphaned lease belonged to. When `stickyFor` is
 * set, workflow tasks of runs that another worker holds a live sticky claim on
 * (see `createStickyRouter`) are skipped; an expired claim no longer blocks,
 * and neither does the claim of a worker whose heartbeat expired (see
 * `createWorkerHeartbeats`).
 *
 * `taskTypes` limits the call to tasks of those types (default both), which
 * is how a worker keeps separate pools for decisions and steps.
 *
 * Tasks are taken in priority order, highest first (a task has its run's
 * priority). Tasks of equal priority are spread across namespaces: each
 * namespace's oldest task comes before any namespace's second, and among
 * namespaces the one served least recently goes first, so a namespace with a
 * deep backlog cannot hold back a namespace with a few tasks. Only the
 * namespaces with a pending or leased task in the queue are probed, so a poll
 * of an empty queue costs the same with ten namespaces as with a thousand.
 *
 * Tasks held back by a pause (see `createPauseControl`) are skipped: a
 * paused namespace or queue lane is not scanned at all, and a paused run's
 * tasks are passed over. They are leased once the pause is resumed.
 *
 * Taking a task whose lease expired counts as a reclaim. A task reclaimed
 * for the `poisonThreshold`th time is quarantined instead of delivered.
 */
export interface DequeueOptions {
  readonly queueName: string;
  readonly visibilityTimeoutMs: number;
  readonly limit?: number;
  readonly workerId?: string;
  readonly workerVersion?: string;
  readonly stickyFor?: string;
  readonly taskTypes?: readonly TaskType[];
}

/**
 * A postgres-backed task queue. Dequeue uses `FOR UPDATE SKIP LOCKED`, so
 * concurrent consumers never receive the same delivery. A run has at most
 * one pending `WORKFLOW_TASK`: enqueueing another one while one is pending
 * merges into it (it becomes visible at the earlier of the two times) and
 * `enqueue` resolves the pending task's id, and a workflow task that goes
 * back to pending while another one waits is completed instead, so a burst
 * of step results causes one decision, not one per result. `quarantine` parks a
 * leased task for an operator with a reason, and resolves `false` when the
 * lease is no longer current.
 */
export interface TaskQueue {
  enqueue(input: EnqueueInput): Promise<string>;
  dequeue(options: DequeueOptions): Promise<LeasedTask[]>;
  ack(taskId: string, leaseToken: string): Promise<boolean>;
  /** Acks every lease in one statement; resolves one `ack` result per lease, in order. */
  ackMany?(leases: readonly LeaseRef[]): Promise<boolean[]>;
  /** Extends every lease in one statement; resolves one `extend` result per lease, in order. */
  extendMany?(leases: readonly LeaseRef[], visibilityTimeoutMs: number): Promise<boolean[]>;
  nack(taskId: string, leaseToken: string, delayMs?: number): Promise<boolean>;
  quarantine(taskId: string, leaseToken: string, reason: string): Promise<boolean>;
  extend(taskId: string, leaseToken: string, visibilityTimeoutMs: number): Promise<boolean>;
}

/**
 * One lease `TaskQueue.ackMany` and `TaskQueue.extendMany` act on: a task and
 * the lease token of the delivery holding it.
 */
export interface LeaseRef {
  readonly taskId: string;
  readonly leaseToken: string;
}

/**
 * Builds the queue name for a namespace, so two namespaces using the same
 * queue name never share tasks.
 */
export function taskQueueName(namespace: string, queue: string): string {
  return `${namespace}/${queue}`;
}

interface TaskRow {
  id: string;
  namespace_id: string;
  run_id: string;
  queue_name: string;
  task_type: TaskType;
  payload: unknown;
  attempts: number;
  reclaim_count: number;
  lease_token: string;
  visible_at: Date;
  priority: number;
  concurrency_key: string | null;
  step_concurrency_key: string | null;
}

function toLeasedTask(row: TaskRow): LeasedTask {
  return {
    id: row.id,
    namespaceId: row.namespace_id,
    runId: row.run_id,
    queueName: row.queue_name,
    taskType: row.task_type,
    payload: row.payload,
    attempts: row.attempts,
    reclaims: row.reclaim_count,
    leaseToken: row.lease_token,
    visibleAt: row.visible_at,
    priority: row.priority,
    concurrencyKey: row.concurrency_key,
    stepConcurrencyKey: row.step_concurrency_key,
  };
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
}

function resolveTaskTypes(taskTypes: readonly TaskType[] | undefined): TaskType[] {
  if (taskTypes === undefined) {
    return [...TASK_TYPES];
  }
  const unknown = taskTypes.filter((type) => !TASK_TYPES.includes(type));
  if (taskTypes.length === 0 || unknown.length > 0) {
    throw new RangeError(
      `taskTypes must name at least one of ${TASK_TYPES.join(", ")}, got [${taskTypes.join(", ")}]`,
    );
  }
  return [...new Set(taskTypes)];
}

const DATABASE_NOW = "now()";

function at(placeholder: string): string {
  return `coalesce(${placeholder}::timestamptz, ${DATABASE_NOW})`;
}

/**
 * Creates a `TaskQueue` over `pool`. `features` names the flow control
 * features its dequeue serves (default all of them, see `DequeueFeatures`);
 * a deployment that leaves one off pays for none of its joins. Without `clock`, every lease, visibility
 * and extend decision uses the database's time, so hosts whose own clocks
 * disagree still agree on who holds a lease. A `clock` replaces it, which is
 * how tests move time without waiting; production code leaves it out.
 *
 * `ack`, `nack` and `extend` resolve `true` when the given lease was still
 * current and the change applied, and `false` when it was not (the task was
 * already acked, or redelivered to another consumer after its visibility
 * timeout). `extend` also resolves `false` once the lease has expired.
 *
 * A lease ends at the later of the `visible_at` the dequeue set and the
 * `lease_extended_until` its heartbeats move forward. The heartbeat writes
 * only that column, which no index covers, so Postgres can apply it as a
 * HOT update without touching the indexes of `tasks`.
 */
export function createTaskQueue(
  pool: Pool,
  options: {
    readonly clock?: ClockSource;
    readonly poisonThreshold?: number;
    readonly features?: Partial<DequeueFeatures>;
  } = {},
): TaskQueue {
  const clock = options.clock;
  const features: DequeueFeatures = { ...ALL_DEQUEUE_FEATURES, ...options.features };
  const instant = (): Date | null => clock?.now() ?? null;
  const poisonThreshold = options.poisonThreshold ?? DEFAULT_POISON_THRESHOLD;
  assertPositiveInteger("poisonThreshold", poisonThreshold);

  async function settleLeases(
    leases: readonly LeaseRef[],
    sql: string,
    extra: readonly unknown[],
  ): Promise<boolean[]> {
    if (leases.length === 0) {
      return [];
    }
    const result = await pool.query<{ id: string; lease_token: string }>(sql, [
      leases.map((lease) => lease.taskId),
      leases.map((lease) => lease.leaseToken),
      instant(),
      ...extra,
    ]);
    const settled = new Set(result.rows.map((row) => `${row.id}/${row.lease_token}`));
    return leases.map((lease) => settled.has(`${lease.taskId}/${lease.leaseToken}`));
  }

  function ackLeases(leases: readonly LeaseRef[]): Promise<boolean[]> {
    return settleLeases(
      leases,
      `update tasks set state = 'COMPLETED', lease_token = null, leased_by = null,
           leased_by_version = null, updated_at = ${at("$3")}
       from unnest($1::uuid[], $2::uuid[]) as settled (id, lease_token)
       where tasks.id = settled.id and tasks.lease_token = settled.lease_token
         and tasks.state = 'LEASED'
       returning settled.id, settled.lease_token`,
      [],
    );
  }

  function extendLeases(
    leases: readonly LeaseRef[],
    visibilityTimeoutMs: number,
  ): Promise<boolean[]> {
    assertPositiveInteger("visibilityTimeoutMs", visibilityTimeoutMs);
    return settleLeases(
      leases,
      `update tasks
       set lease_extended_until = ${at("$3")} + $4 * interval '1 millisecond',
           updated_at = ${at("$3")}
       from unnest($1::uuid[], $2::uuid[]) as beat (id, lease_token)
       where tasks.id = beat.id and tasks.lease_token = beat.lease_token
         and tasks.state = 'LEASED'
         and greatest(tasks.visible_at, coalesce(tasks.lease_extended_until, tasks.visible_at))
             > ${at("$3")}
       returning beat.id, beat.lease_token`,
      [visibilityTimeoutMs],
    );
  }

  return {
    async enqueue(input: EnqueueInput): Promise<string> {
      const delayMs = input.delayMs ?? 0;
      assertNonNegativeInteger("delayMs", delayMs);
      if (input.taskType === "WORKFLOW_TASK") {
        return enqueueWorkflowTaskOnClient(pool, {
          namespaceId: input.namespaceId,
          runId: input.runId,
          queueName: input.queueName,
          payload: input.payload ?? {},
          visibleAt: instant(),
          delayMs,
        });
      }
      const result = await pool.query<{ id: string }>(
        `insert into tasks (namespace_id, run_id, queue_name, task_type, payload, visible_at)
         values ($1, $2, $3, $4, $5::jsonb, ${at("$6")} + $7 * interval '1 millisecond')
         returning id`,
        [
          input.namespaceId,
          input.runId,
          input.queueName,
          input.taskType,
          JSON.stringify(input.payload ?? {}),
          instant(),
          delayMs,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("task insert returned no row");
      }
      return row.id;
    },

    async dequeue(dequeueOptions: DequeueOptions): Promise<LeasedTask[]> {
      const limit = dequeueOptions.limit ?? 1;
      assertPositiveInteger("visibilityTimeoutMs", dequeueOptions.visibilityTimeoutMs);
      assertPositiveInteger("limit", limit);
      const taskTypes = resolveTaskTypes(dequeueOptions.taskTypes);
      const held = features.pauses ? await readHeldBack(pool, dequeueOptions.queueName) : undefined;
      const statement = buildDequeueStatement(
        {
          queueName: dequeueOptions.queueName,
          now: instant(),
          visibilityTimeoutMs: dequeueOptions.visibilityTimeoutMs,
          limit,
          workerId: dequeueOptions.workerId ?? null,
          workerVersion: dequeueOptions.workerVersion ?? null,
          stickyFor: dequeueOptions.stickyFor ?? null,
          poisonThreshold,
          taskTypes,
        },
        held,
        features,
      );
      const result = await pool.query<TaskRow>(statement.text, [...statement.values]);
      return result.rows.map(toLeasedTask);
    },

    async ack(taskId: string, leaseToken: string): Promise<boolean> {
      const [acked] = await ackLeases([{ taskId, leaseToken }]);
      return acked ?? false;
    },

    ackMany(leases: readonly LeaseRef[]): Promise<boolean[]> {
      return ackLeases(leases);
    },

    async nack(taskId: string, leaseToken: string, delayMs = 0): Promise<boolean> {
      assertNonNegativeInteger("delayMs", delayMs);
      return requeueTaskOnClient(pool, {
        taskId,
        fromState: "LEASED",
        leaseToken,
        at: instant(),
        delayMs,
      });
    },

    async quarantine(taskId: string, leaseToken: string, reason: string): Promise<boolean> {
      const result = await pool.query(
        `update tasks
         set state = 'QUARANTINED', lease_token = null, leased_by = null,
             leased_by_version = null, leased_at = null, quarantined_at = ${at("$3")},
             quarantine_reason = $4, updated_at = ${at("$3")}
         where id = $1 and lease_token = $2 and state = 'LEASED'`,
        [taskId, leaseToken, instant(), reason],
      );
      return result.rowCount === 1;
    },

    async extend(
      taskId: string,
      leaseToken: string,
      visibilityTimeoutMs: number,
    ): Promise<boolean> {
      const [extended] = await extendLeases([{ taskId, leaseToken }], visibilityTimeoutMs);
      return extended ?? false;
    },

    extendMany(leases: readonly LeaseRef[], visibilityTimeoutMs: number): Promise<boolean[]> {
      return extendLeases(leases, visibilityTimeoutMs);
    },
  };
}
