create or replace function record_step_result(
  p_run_id uuid,
  p_step_id text,
  p_attempt_key text,
  p_result jsonb,
  p_error jsonb,
  p_event_type text,
  p_event_payload text,
  p_version integer,
  p_task_id uuid,
  p_lease_token uuid,
  p_follow_up_queue text,
  p_follow_up_payload jsonb,
  p_now timestamptz
) returns table (
  recorded boolean,
  run_closed boolean,
  stored_result jsonb,
  stored_error jsonb,
  acked boolean
)
language plpgsql
set search_path from current
as $$
#variable_conflict use_column
declare
  run_status text;
  current_seq bigint;
  existing record;
  run_key timestamptz;
begin
  recorded := false;
  run_closed := false;
  acked := false;
  if p_step_id is not null or p_task_id is not null then
    select run.status, run.created_at into run_status, run_key
    from workflow_runs run where run.id = p_run_id for update;
  end if;
  if p_task_id is not null then
    perform 1 from tasks
    where tasks.id = p_task_id and tasks.lease_token = p_lease_token and tasks.state = 'LEASED'
    for update;
    if not found then
      return next;
      return;
    end if;
  end if;
  if p_step_id is not null then
    if run_status is not null and run_status <> 'RUNNING' then
      run_closed := true;
    else
      select stored.result, stored.error into existing
      from step_results stored where stored.run_id = p_run_id and stored.step_id = p_step_id;
      if found then
        stored_result := existing.result;
        stored_error := existing.error;
      else
        insert into step_results (run_id, step_id, attempt_key, result, error)
        values (p_run_id, p_step_id, p_attempt_key, p_result, p_error);
        select greatest(
          coalesce((select max(stored.sequence_number) from run_events stored
      where stored.run_id = p_run_id and stored.run_created_at = run_key), 0),
          coalesce((select snapshot.last_sequence_number from run_snapshots snapshot where snapshot.run_id = p_run_id), 0)
        ) into current_seq;
        insert into run_events (run_id, sequence_number, event_type, payload, event_version, run_created_at)
        values (p_run_id, current_seq + 1, p_event_type, p_event_payload::jsonb, p_version, run_key);
        recorded := true;
      end if;
    end if;
  end if;
  if p_follow_up_queue is not null and not run_closed then
    insert into tasks (namespace_id, run_id, queue_name, task_type, payload, visible_at)
    select run.namespace_id, run.id, p_follow_up_queue, 'WORKFLOW_TASK', p_follow_up_payload,
           coalesce(p_now, now())
    from workflow_runs run where run.id = p_run_id;
  end if;
  if p_task_id is not null then
    update tasks
    set state = 'COMPLETED', lease_token = null, leased_by = null, leased_by_version = null,
        updated_at = coalesce(p_now, now())
    where tasks.id = p_task_id and tasks.lease_token = p_lease_token and tasks.state = 'LEASED';
    acked := found;
  end if;
  return next;
end;
$$;

drop function requeue_task(uuid, text, uuid, timestamptz, timestamptz);
drop function enqueue_workflow_task(uuid, uuid, text, jsonb, timestamptz);
