create or replace function retire_finished_tasks(p_before timestamptz, p_limit integer)
returns integer
language plpgsql
set search_path from current
as $$
declare
  moved integer;
begin
  with finished as (
    select t.id from tasks t
    join workflow_runs run on run.id = t.run_id
    where t.state = 'COMPLETED' and t.updated_at <= p_before
      and not exists (select 1 from concurrency_slots slot where slot.task_id = t.id)
    order by t.updated_at, t.id
    limit p_limit
    for update of t skip locked
    for key share of run skip locked
  ), retired as (
    delete from tasks t using finished where t.id = finished.id
    returning t.*
  )
  insert into task_history
    (id, namespace_id, run_id, queue_name, task_type, payload, attempts, reclaim_count, priority,
     lease_seq, created_at, completed_at)
  select id, namespace_id, run_id, queue_name, task_type, payload, attempts, reclaim_count,
         priority, lease_seq, created_at, updated_at
  from retired
  on conflict (id) do nothing;
  get diagnostics moved = row_count;
  return moved;
end;
$$;
