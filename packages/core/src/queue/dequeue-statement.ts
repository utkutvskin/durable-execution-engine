import type { Pool } from "pg";

/**
 * The values one dequeue statement binds, by meaning rather than position.
 */
export interface DequeueStatementInput {
  readonly queueName: string;
  readonly now: Date | null;
  readonly visibilityTimeoutMs: number;
  readonly limit: number;
  readonly workerId: string | null;
  readonly workerVersion: string | null;
  readonly stickyFor: string | null;
  readonly poisonThreshold: number;
  readonly taskTypes: readonly string[];
}

/**
 * The pauses that concern one dequeue: the namespaces whose lanes are not
 * scanned and the runs whose tasks are passed over.
 */
export interface HeldBack {
  readonly namespaceIds: readonly string[];
  readonly runIds: readonly string[];
}

/**
 * A dequeue statement and the values it binds, in placeholder order.
 */
export interface DequeueStatement {
  readonly text: string;
  readonly values: readonly unknown[];
}

/**
 * The flow control features a dequeue serves. A feature that is off costs
 * the dequeue nothing: its joins, filters and orderings are left out of the
 * statement. `priorities` off takes tasks across namespaces by fairness
 * alone (each lane still hands out its own tasks in priority order, which is
 * the order of its index). `concurrencyKeys` off passes over every task that
 * carries a run or step concurrency key, so such a task waits for a queue
 * that serves the feature instead of running past its limit. `stickiness`
 * off ignores sticky claims and `DequeueOptions.stickyFor`. `pauses` off
 * reads no pause and skips none.
 *
 * @experimental
 */
export interface DequeueFeatures {
  readonly priorities: boolean;
  readonly concurrencyKeys: boolean;
  readonly stickiness: boolean;
  readonly pauses: boolean;
}

/**
 * Every dequeue feature on, the default of `createTaskQueue`.
 *
 * @experimental
 */
export const ALL_DEQUEUE_FEATURES: DequeueFeatures = Object.freeze({
  priorities: true,
  concurrencyKeys: true,
  stickiness: true,
  pauses: true,
});

const NOTHING_HELD_BACK: HeldBack = { namespaceIds: [], runIds: [] };

/**
 * Reads the pauses that concern a dequeue of `queueName`.
 */
export async function readHeldBack(pool: Pool, queueName: string): Promise<HeldBack> {
  const pauses = await pool.query<{ scope: string; namespace_id: string; run_id: string | null }>(
    `select scope, namespace_id, run_id from pauses
     where scope in ('namespace', 'run') or (scope = 'queue' and queue_name = $1)`,
    [queueName],
  );
  return {
    namespaceIds: pauses.rows.filter((row) => row.scope !== "run").map((row) => row.namespace_id),
    runIds: pauses.rows.flatMap((row) => (row.run_id === null ? [] : [row.run_id])),
  };
}

interface Parameters {
  readonly values: unknown[];
  named(name: keyof DequeueStatementInput): string;
  uuids(ids: readonly string[]): string;
}

function createParameters(input: DequeueStatementInput): Parameters {
  const values: unknown[] = [];
  const placeholders = new Map<keyof DequeueStatementInput, string>();
  const push = (value: unknown): string => {
    values.push(value);
    return `$${String(values.length)}`;
  };
  return {
    values,
    named(name: keyof DequeueStatementInput): string {
      const placeholder = placeholders.get(name) ?? push(input[name]);
      placeholders.set(name, placeholder);
      return placeholder;
    },
    uuids(ids: readonly string[]): string {
      return `${push([...ids])}::uuid[]`;
    },
  };
}

function stickinessFilter(stickyFor: string, now: string): string {
  return `and (${stickyFor}::text is null or task_type <> 'WORKFLOW_TASK' or not exists (
                 select 1 from run_stickiness sticky
                 where sticky.run_id = tasks.run_id
                   and sticky.worker_id <> ${stickyFor}
                   and sticky.expires_at > ${now}
                   and not exists (
                     select 1 from worker_heartbeats beat
                     where beat.worker_id = sticky.worker_id
                       and beat.expires_at <= ${now}
                   )
               ))`;
}

function concurrencyFilter(now: string): string {
  return `and (concurrency_key is null or exists (
                 select 1 from concurrency_slots held
                 where held.scope = 'run' and held.run_id = tasks.run_id
               ) or (
                 select count(*) from concurrency_slots held
                 where held.namespace_id = tasks.namespace_id and held.scope = 'run'
                   and held.concurrency_key = tasks.concurrency_key
               ) < concurrency_limit)
               and (step_concurrency_key is null or (
                 select count(*) from concurrency_slots held
                 where held.namespace_id = tasks.namespace_id and held.scope = 'step'
                   and held.concurrency_key = tasks.step_concurrency_key
                   and held.expires_at > ${now}
               ) < step_concurrency_limit)`;
}

function slotAcquisition(now: string, visibility: string): string {
  return `run_requests as (
           select distinct on (namespace_id, run_id)
                  namespace_id, run_id, concurrency_key, concurrency_limit, position
           from next
           where not poisoned and concurrency_key is not null and not run_holds
           order by namespace_id, run_id, position
         ),
         requests as (
           select 'run' as scope, namespace_id, concurrency_key, concurrency_limit as slot_limit,
                  run_id, null::uuid as task_id, null::uuid as lease_token,
                  null::timestamptz as expires_at,
                  row_number() over (
                    partition by namespace_id, concurrency_key order by position
                  ) as wanted
           from run_requests
           union all
           select 'step', namespace_id, step_concurrency_key, step_concurrency_limit,
                  run_id, id, lease_token,
                  ${now} + ${visibility} * interval '1 millisecond',
                  row_number() over (
                    partition by namespace_id, step_concurrency_key order by position
                  )
           from next
           where not poisoned and step_concurrency_key is not null
         ),
         free_slots as (
           select pools.scope, pools.namespace_id, pools.concurrency_key, free.slot,
                  row_number() over (
                    partition by pools.scope, pools.namespace_id, pools.concurrency_key
                    order by free.slot
                  ) as free_rank
           from (
             select scope, namespace_id, concurrency_key, max(slot_limit) as slot_limit
             from requests group by scope, namespace_id, concurrency_key
           ) pools
           cross join lateral generate_series(0, pools.slot_limit - 1) as free (slot)
           where not exists (
             select 1 from concurrency_slots held
             where held.namespace_id = pools.namespace_id and held.scope = pools.scope
               and held.concurrency_key = pools.concurrency_key and held.slot = free.slot
               and (held.expires_at is null or held.expires_at > ${now})
           )
         ),
         acquired as (
           insert into concurrency_slots
             (namespace_id, scope, concurrency_key, slot, slot_limit, run_id, task_id,
              lease_token, expires_at, acquired_at)
           select requests.namespace_id, requests.scope, requests.concurrency_key,
                  free_slots.slot, requests.slot_limit, requests.run_id, requests.task_id,
                  requests.lease_token, requests.expires_at, ${now}
           from requests
           join free_slots on free_slots.scope = requests.scope
             and free_slots.namespace_id = requests.namespace_id
             and free_slots.concurrency_key = requests.concurrency_key
             and free_slots.free_rank = requests.wanted
           where free_slots.slot < requests.slot_limit
           on conflict (namespace_id, scope, concurrency_key, slot) do update
           set slot_limit = excluded.slot_limit, run_id = excluded.run_id,
               task_id = excluded.task_id, lease_token = excluded.lease_token,
               expires_at = excluded.expires_at, acquired_at = excluded.acquired_at
           where concurrency_slots.expires_at <= ${now}
           returning scope, run_id, task_id
         ),`;
}

const SLOT_COLUMNS = `concurrency_key, concurrency_limit, step_concurrency_key,
                    step_concurrency_limit,`;

const RUN_HOLDS_COLUMN = `,
                    concurrency_key is not null and exists (
                      select 1 from concurrency_slots held
                      where held.scope = 'run' and held.run_id = tasks.run_id
                    ) as run_holds`;

const SLOTS_ACQUIRED = `
             and (next.concurrency_key is null or next.run_holds or next.run_id in (
               select run_id from acquired where scope = 'run'
             ))
             and (next.step_concurrency_key is null or next.id in (
               select task_id from acquired where scope = 'step'
             ))`;

const WITHOUT_CONCURRENCY_KEYS = "and concurrency_key is null and step_concurrency_key is null";

/**
 * Builds the dequeue statement for `input`, with the joins, filters and
 * orderings of the features in `features` only. Without a pause the lane and
 * run filters are left out too, so the statement is the one of an engine
 * without pauses: any extra predicate raises its estimated cost over
 * Postgres' default `jit_above_cost`, and JIT compilation then adds about
 * 100 ms to every poll.
 */
export function buildDequeueStatement(
  input: DequeueStatementInput,
  held: HeldBack = NOTHING_HELD_BACK,
  features: DequeueFeatures = ALL_DEQUEUE_FEATURES,
): DequeueStatement {
  const parameters = createParameters(input);
  const queue = parameters.named("queueName");
  const nowSlot = parameters.named("now");
  const visibility = parameters.named("visibilityTimeoutMs");
  const limit = parameters.named("limit");
  const workerId = parameters.named("workerId");
  const workerVersion = parameters.named("workerVersion");
  const poison = parameters.named("poisonThreshold");
  const taskTypes = parameters.named("taskTypes");
  const now = `coalesce(${nowSlot}::timestamptz, now())`;
  const slots = features.concurrencyKeys;
  const laneFilter =
    held.namespaceIds.length === 0
      ? ""
      : `where lane.namespace_id <> all (${parameters.uuids(held.namespaceIds)})`;
  const runFilter =
    held.runIds.length === 0 ? "" : `and tasks.run_id <> all (${parameters.uuids(held.runIds)})`;
  const stickyFilter = features.stickiness
    ? stickinessFilter(parameters.named("stickyFor"), now)
    : "";
  const priorityPartition = features.priorities ? ", lane_task.priority" : "";
  const priorityOrder = features.priorities ? "priority desc, " : "";
  const text = `with lanes as (
           select lane.namespace_id, lane.task_type,
                  coalesce((
                    select max(served.lease_seq) from tasks served
                    where served.queue_name = ${queue} and served.namespace_id = lane.namespace_id
                      and served.task_type = lane.task_type and served.lease_seq is not null
                  ), 0) as turn
           from open_dequeue_lanes(${queue}, ${taskTypes}::text[]) as lane
           ${laneFilter}
         ),
         candidates as (
           select lane_task.*, lanes.turn,
                  row_number() over (
                    partition by lane_task.namespace_id${priorityPartition}
                    order by lane_task.visible_at, lane_task.created_at, lane_task.id
                  ) as lane_rank
           from lanes cross join lateral (
             select id, namespace_id, run_id, priority, visible_at, created_at,
                    ${slots ? SLOT_COLUMNS : ""}
                    state = 'LEASED' as reclaimed,
                    state = 'LEASED' and reclaim_count + 1 >= ${poison} as poisoned${slots ? RUN_HOLDS_COLUMN : ""}
             from tasks
             where queue_name = ${queue} and namespace_id = lanes.namespace_id
               and task_type = lanes.task_type
               and state in ('PENDING', 'LEASED') and visible_at <= ${now}
               and (state = 'PENDING' or lease_extended_until is null
                    or lease_extended_until <= ${now})
               ${runFilter}
               ${stickyFilter}
               ${slots ? concurrencyFilter(now) : WITHOUT_CONCURRENCY_KEYS}
             order by priority desc, visible_at, created_at, id
             limit ${limit}
             for update skip locked
           ) lane_task
         ),
         next as (
           select id, namespace_id, run_id, reclaimed, poisoned,
                  ${slots ? "run_holds, " + SLOT_COLUMNS : ""}
                  gen_random_uuid() as lease_token,
                  row_number() over (
                    order by ${priorityOrder}lane_rank, turn, visible_at, created_at, id
                  ) as position
           from candidates
           order by position
           limit ${limit}
         ),
         ${slots ? slotAcquisition(now, visibility) : ""}
         parked as (
           update tasks
           set state = 'QUARANTINED', lease_token = null, leased_by = null,
               leased_by_version = null, leased_at = null,
               reclaim_count = tasks.reclaim_count + 1, quarantined_at = ${now},
               quarantine_reason = 'lease lost ' || (tasks.reclaim_count + 1)::text || ' times',
               updated_at = ${now}
           from next
           where tasks.id = next.id and next.poisoned
           returning tasks.id
         ),
         leased as (
           update tasks
           set state = 'LEASED',
               lease_token = next.lease_token,
               lease_seq = nextval('task_lease_seq'),
               attempts = tasks.attempts + 1,
               reclaim_count = tasks.reclaim_count + case when next.reclaimed then 1 else 0 end,
               leased_by = ${workerId},
               leased_by_version = ${workerVersion},
               leased_at = ${now},
               visible_at = ${now} + ${visibility} * interval '1 millisecond',
               lease_extended_until = null,
               updated_at = ${now}
           from next
           where tasks.id = next.id and not next.poisoned${slots ? SLOTS_ACQUIRED : ""}
           returning tasks.id, tasks.namespace_id, tasks.run_id, queue_name, task_type, payload,
                     attempts, reclaim_count, tasks.lease_token, visible_at, priority, tasks.concurrency_key,
                     tasks.step_concurrency_key, next.position
         )
         select id, namespace_id, run_id, queue_name, task_type, payload,
                attempts, reclaim_count, lease_token, visible_at, priority, concurrency_key,
                step_concurrency_key
         from leased order by position`;
  return { text, values: parameters.values };
}
