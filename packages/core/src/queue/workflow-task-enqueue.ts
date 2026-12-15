import type { Pool, PoolClient } from "pg";

/**
 * What `enqueueWorkflowTaskOnClient` needs: the existing run whose workflow
 * should decide again, its queue, the payload naming the cause, and when the
 * task becomes visible: `delayMs` (default 0) after `visibleAt`, or after the
 * database's `now()` when `visibleAt` is absent or null.
 */
export interface WorkflowTaskEnqueueInput {
  readonly namespaceId: string;
  readonly runId: string;
  readonly queueName: string;
  readonly payload: unknown;
  readonly visibleAt?: Date | null;
  readonly delayMs?: number;
}

/**
 * Enqueues a `WORKFLOW_TASK` for an existing run through
 * `enqueue_workflow_task` (migration 0045), inside the caller's transaction
 * when `client` is a checked-out client. The function locks the run before
 * any task, the order of ADR-0072, and merges the work into the run's pending
 * workflow task when it has one that has not been attempted yet. Resolves the
 * id of the task that carries the work: the pending one or a new one.
 */
export async function enqueueWorkflowTaskOnClient(
  client: Pool | PoolClient,
  input: WorkflowTaskEnqueueInput,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `select enqueue_workflow_task($1, $2, $3, $4::jsonb,
       coalesce($5::timestamptz, now()) + $6 * interval '1 millisecond') as id`,
    [
      input.namespaceId,
      input.runId,
      input.queueName,
      JSON.stringify(input.payload ?? {}),
      input.visibleAt ?? null,
      input.delayMs ?? 0,
    ],
  );
  const id = result.rows[0]?.id;
  if (id === undefined) {
    throw new Error(`enqueue_workflow_task returned no task for run ${input.runId}`);
  }
  return id;
}

/**
 * Hands a task back to the queue through `requeue_task` (migration 0045):
 * `PENDING`, its lease cleared, updated at `at` (the database's `now()` when
 * null) and visible `delayMs` after it. Only a task in `fromState`, holding
 * `leaseToken` when one is given, moves. A workflow task locks its run before
 * the task row (ADR-0072) and folds into, or replaces, a pending workflow
 * task of the same run, so a run never has two. Leaving `QUARANTINED` resets
 * the reclaim count. Resolves `false`, writing nothing, when the task is not
 * in that state or holds another lease.
 */
export async function requeueTaskOnClient(
  client: Pool | PoolClient,
  task: {
    readonly taskId: string;
    readonly fromState: "LEASED" | "QUARANTINED";
    readonly leaseToken: string | null;
    readonly at: Date | null;
    readonly delayMs?: number;
  },
): Promise<boolean> {
  const result = await client.query<{ moved: boolean }>(
    `select requeue_task($1, $2, $3,
                         coalesce($4::timestamptz, now()) + $5 * interval '1 millisecond',
                         coalesce($4::timestamptz, now())) as moved`,
    [task.taskId, task.fromState, task.leaseToken, task.at, task.delayMs ?? 0],
  );
  return result.rows[0]?.moved === true;
}
