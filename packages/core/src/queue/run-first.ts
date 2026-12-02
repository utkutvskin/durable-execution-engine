/**
 * The `with` clause and the predicate that make an `update tasks` statement
 * lock the run of a workflow task before the task row itself, the order of
 * ADR-0072. Moving a workflow task to `PENDING` fires the merge trigger of
 * migration 0031, which locks the run; without this the statement would
 * hold the task while it waits for the run. `taskId` is the placeholder of
 * the task id, for example `$1`. Step tasks lock nothing extra.
 */
export function runFirstLock(taskId: string): { readonly cte: string; readonly predicate: string } {
  return {
    cte: `with owning_run as (
       select r.id from workflow_runs r
       join tasks owned on owned.run_id = r.id
       where owned.id = ${taskId} and owned.task_type = 'WORKFLOW_TASK'
       for no key update of r
     )`,
    predicate: `(tasks.task_type <> 'WORKFLOW_TASK' or tasks.run_id in (select id from owning_run))`,
  };
}
