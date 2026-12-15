create function enqueue_workflow_task(
  p_namespace_id uuid,
  p_run_id uuid,
  p_queue_name text,
  p_payload jsonb,
  p_visible_at timestamptz default null
) returns uuid
language plpgsql
set search_path from current
as $$
declare
  owner record;
  visible timestamptz := coalesce(p_visible_at, now());
  pending record;
  created_id uuid;
begin
  select run.priority, run.concurrency_key, run.concurrency_limit into owner
  from workflow_runs run where run.id = p_run_id for no key update;
  select waiting.id, waiting.attempts, waiting.visible_at, waiting.priority,
         waiting.concurrency_key, waiting.concurrency_limit
  into pending
  from tasks waiting
  where waiting.run_id = p_run_id and waiting.task_type = 'WORKFLOW_TASK'
    and waiting.state = 'PENDING'
  for update;
  if found and pending.attempts = 0 then
    update tasks
    set visible_at = least(pending.visible_at, visible),
        priority = greatest(pending.priority, coalesce(owner.priority, 0)),
        concurrency_key = coalesce(pending.concurrency_key, owner.concurrency_key),
        concurrency_limit = coalesce(pending.concurrency_limit, owner.concurrency_limit)
    where id = pending.id;
    return pending.id;
  end if;
  if found then
    update tasks set state = 'COMPLETED', updated_at = now() where id = pending.id;
  end if;
  insert into tasks (namespace_id, run_id, queue_name, task_type, payload, visible_at)
  values (p_namespace_id, p_run_id, p_queue_name, 'WORKFLOW_TASK', coalesce(p_payload, '{}'::jsonb),
          case when pending.id is null then visible else least(pending.visible_at, visible) end)
  returning id into created_id;
  if pending.id is not null then
    update tasks
    set priority = greatest(tasks.priority, pending.priority),
        concurrency_key = coalesce(tasks.concurrency_key, pending.concurrency_key),
        concurrency_limit = coalesce(tasks.concurrency_limit, pending.concurrency_limit)
    where id = created_id;
  end if;
  return created_id;
end;
$$;

create function requeue_task(
  p_task_id uuid,
  p_from_state text,
  p_lease_token uuid,
  p_visible_at timestamptz,
  p_updated_at timestamptz
) returns boolean
language plpgsql
set search_path from current
as $$
declare
  target record;
  moving record;
  pending record;
begin
  select task.run_id, task.task_type into target from tasks task where task.id = p_task_id;
  if not found then
    return false;
  end if;
  if target.task_type = 'WORKFLOW_TASK' then
    perform 1 from workflow_runs run where run.id = target.run_id for no key update;
  end if;
  select task.id, task.created_at, task.priority, task.concurrency_key, task.concurrency_limit
  into moving
  from tasks task
  where task.id = p_task_id and task.state = p_from_state
    and (p_lease_token is null or task.lease_token = p_lease_token)
  for update;
  if not found then
    return false;
  end if;
  if target.task_type <> 'WORKFLOW_TASK' then
    update tasks
    set state = 'PENDING', lease_token = null, leased_by = null, leased_by_version = null,
        visible_at = p_visible_at, updated_at = p_updated_at,
        reclaim_count = case when p_from_state = 'QUARANTINED' then 0 else reclaim_count end,
        quarantined_at = null, quarantine_reason = null
    where id = p_task_id;
    return true;
  end if;
  select waiting.id, waiting.attempts, waiting.created_at, waiting.visible_at, waiting.priority,
         waiting.concurrency_key, waiting.concurrency_limit
  into pending
  from tasks waiting
  where waiting.run_id = target.run_id and waiting.task_type = 'WORKFLOW_TASK'
    and waiting.state = 'PENDING' and waiting.id <> p_task_id
  for update;
  if pending.id is not null and (pending.attempts = 0 or pending.created_at >= moving.created_at) then
    update tasks
    set visible_at = least(pending.visible_at, p_visible_at),
        priority = greatest(pending.priority, moving.priority),
        concurrency_key = coalesce(pending.concurrency_key, moving.concurrency_key),
        concurrency_limit = coalesce(pending.concurrency_limit, moving.concurrency_limit)
    where id = pending.id;
    update tasks
    set state = 'COMPLETED', lease_token = null, leased_by = null, leased_by_version = null,
        visible_at = p_visible_at, updated_at = p_updated_at,
        reclaim_count = case when p_from_state = 'QUARANTINED' then 0 else reclaim_count end,
        quarantined_at = null, quarantine_reason = null
    where id = p_task_id;
    return true;
  end if;
  if pending.id is not null then
    update tasks set state = 'COMPLETED', updated_at = p_updated_at where id = pending.id;
  end if;
  update tasks
  set state = 'PENDING', lease_token = null, leased_by = null, leased_by_version = null,
      visible_at = case when pending.id is null then p_visible_at
                        else least(pending.visible_at, p_visible_at) end,
      priority = greatest(moving.priority, coalesce(pending.priority, moving.priority)),
      concurrency_key = coalesce(moving.concurrency_key, pending.concurrency_key),
      concurrency_limit = coalesce(moving.concurrency_limit, pending.concurrency_limit),
      updated_at = p_updated_at,
      reclaim_count = case when p_from_state = 'QUARANTINED' then 0 else reclaim_count end,
      quarantined_at = null, quarantine_reason = null
  where id = p_task_id;
  return true;
end;
$$;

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
    perform enqueue_workflow_task(run.namespace_id, run.id, p_follow_up_queue, p_follow_up_payload,
                                  coalesce(p_now, now()))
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
