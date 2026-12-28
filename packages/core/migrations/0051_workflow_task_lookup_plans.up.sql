create or replace function enqueue_workflow_task(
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
  execute
    'select waiting.id, waiting.attempts, waiting.visible_at, waiting.priority,
            waiting.concurrency_key, waiting.concurrency_limit
     from tasks waiting
     where waiting.run_id = $1 and waiting.task_type = ''WORKFLOW_TASK''
       and waiting.state = ''PENDING''
     for update'
  into pending using p_run_id;
  if pending.id is not null and pending.attempts = 0 then
    update tasks
    set visible_at = least(pending.visible_at, visible),
        priority = greatest(pending.priority, coalesce(owner.priority, 0)),
        concurrency_key = coalesce(pending.concurrency_key, owner.concurrency_key),
        concurrency_limit = coalesce(pending.concurrency_limit, owner.concurrency_limit)
    where id = pending.id;
    return pending.id;
  end if;
  if pending.id is not null then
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

create or replace function requeue_task(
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
  execute
    'select waiting.id, waiting.attempts, waiting.created_at, waiting.visible_at, waiting.priority,
            waiting.concurrency_key, waiting.concurrency_limit
     from tasks waiting
     where waiting.run_id = $1 and waiting.task_type = ''WORKFLOW_TASK''
       and waiting.state = ''PENDING'' and waiting.id <> $2
     for update'
  into pending using target.run_id, p_task_id;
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
