create function run_started_payload(
  p_workflow_type text,
  p_input jsonb,
  p_search_attributes jsonb,
  p_memo jsonb
) returns jsonb
language sql
immutable
as $$
  select jsonb_build_object('type', 'run_started', 'workflowType', p_workflow_type, 'input', p_input)
    || case
         when p_search_attributes is null or p_search_attributes = '{}'::jsonb then '{}'::jsonb
         else jsonb_build_object('searchAttributes', p_search_attributes)
       end
    || case when p_memo is null then '{}'::jsonb else jsonb_build_object('memo', p_memo) end
$$;

create function apply_start_timeouts(
  p_run_id uuid,
  p_started_at timestamptz,
  p_run_timeout_ms bigint,
  p_execution_timeout_ms bigint
) returns void
language plpgsql
set search_path from current
as $$
declare
  deadline timestamptz;
begin
  if p_run_timeout_ms is null and p_execution_timeout_ms is null then
    return;
  end if;
  deadline := p_started_at + p_execution_timeout_ms * interval '1 millisecond';
  update workflow_runs
  set run_timeout_ms = p_run_timeout_ms, execution_deadline = deadline
  where id = p_run_id;
  if p_run_timeout_ms is not null then
    insert into timers (run_id, timer_id, fire_at)
    values (p_run_id, 'run-timeout', p_started_at + p_run_timeout_ms * interval '1 millisecond')
    on conflict (run_id, timer_id) do nothing;
  end if;
  if deadline is not null then
    insert into timers (run_id, timer_id, fire_at)
    values (p_run_id, 'execution-timeout', deadline)
    on conflict (run_id, timer_id) do nothing;
  end if;
end;
$$;

create function fire_pending_start(
  p_id uuid,
  p_singleton_key text default null,
  p_started_payload text default null,
  p_version integer default 1
) returns uuid
language plpgsql
set search_path from current
as $$
declare
  pending pending_starts%rowtype;
  inserted record;
  memo jsonb;
  search_attributes jsonb;
begin
  select * into pending from pending_starts where id = p_id;
  if not found then
    raise exception 'pending start % does not exist', p_id using errcode = '22023';
  end if;
  memo := pending.options -> 'memo';
  search_attributes := coalesce(pending.options -> 'searchAttributes', '{}'::jsonb);
  select * into inserted from insert_run(
    pending.namespace_id,
    pending.workflow_type,
    pending.input,
    null,
    pending.queue_name,
    search_attributes,
    memo,
    coalesce((pending.options ->> 'priority')::integer, 0),
    pending.id,
    p_singleton_key,
    null,
    coalesce(
      p_started_payload,
      run_started_payload(pending.workflow_type, pending.input, search_attributes, memo)::text
    ),
    p_version,
    jsonb_build_object('reason', pending.kind),
    null
  );
  if not found then
    raise exception 'pending start % could not insert its run', p_id;
  end if;
  perform apply_start_timeouts(
    inserted.id,
    inserted.started_at,
    ceil((pending.options ->> 'runTimeoutMs')::numeric)::bigint,
    ceil((pending.options ->> 'executionTimeoutMs')::numeric)::bigint
  );
  delete from pending_starts where id = p_id;
  return inserted.id;
end;
$$;

create function start_run(
  p_namespace_id uuid,
  p_workflow_type text,
  p_input jsonb,
  p_queue_name text,
  p_now timestamptz,
  p_idempotency_key text default null,
  p_idempotency_ttl_ms bigint default null,
  p_debounce_key text default null,
  p_debounce_window_ms bigint default null,
  p_singleton_key text default null,
  p_singleton_when_open text default null,
  p_priority integer default 0,
  p_search_attributes jsonb default '{}'::jsonb,
  p_memo jsonb default null,
  p_run_timeout_ms bigint default null,
  p_execution_timeout_ms bigint default null,
  p_started_payload text default null,
  p_version integer default 1,
  p_traceparent text default null
) returns table (
  outcome text,
  run_id uuid,
  stored_workflow_type text,
  stored_input jsonb,
  pending_kind text,
  pending_key text,
  pending_fire_at timestamptz,
  pending_start_count integer
)
language plpgsql
set search_path from current
as $$
#variable_conflict use_column
declare
  input_value jsonb := coalesce(p_input, 'null'::jsonb);
  when_open text := coalesce(p_singleton_when_open, 'refuse');
  existing record;
  pending pending_starts%rowtype;
  open_run uuid;
  queued boolean;
  inserted record;
  start_options jsonb;
begin
  if p_workflow_type is null or p_workflow_type = '' then
    raise exception 'workflow_type must not be empty' using errcode = '22023';
  end if;
  if p_idempotency_ttl_ms is not null and p_idempotency_ttl_ms <= 0 then
    raise exception 'idempotencyTtlMs must be a positive integer of milliseconds'
      using errcode = '22023';
  end if;
  if p_idempotency_ttl_ms is not null and p_idempotency_key is null then
    raise exception 'idempotencyTtlMs needs an idempotency key' using errcode = '22023';
  end if;
  if (p_debounce_key is null) <> (p_debounce_window_ms is null) then
    raise exception 'debounce needs both a key and a window' using errcode = '22023';
  end if;
  if p_debounce_key is not null then
    if length(p_debounce_key) not between 1 and 256 then
      raise exception 'debounce key must be a string of 1 to 256 characters' using errcode = '22023';
    end if;
    if p_debounce_window_ms <= 0 then
      raise exception 'debounce windowMs must be a positive integer of milliseconds'
        using errcode = '22023';
    end if;
    if p_singleton_key is not null then
      raise exception 'debounce cannot be combined with singleton' using errcode = '22023';
    end if;
    if p_idempotency_key is not null then
      raise exception 'debounce cannot be combined with an idempotency key' using errcode = '22023';
    end if;
  end if;
  if p_singleton_key is not null then
    if length(p_singleton_key) not between 1 and 256 then
      raise exception 'singleton key must be a string of 1 to 256 characters' using errcode = '22023';
    end if;
    if when_open not in ('refuse', 'queue') then
      raise exception 'singleton whenOpen must be "refuse" or "queue"' using errcode = '22023';
    end if;
    if when_open = 'queue' and p_idempotency_key is not null then
      raise exception 'a queued singleton start cannot be combined with an idempotency key'
        using errcode = '22023';
    end if;
  end if;
  if p_priority is null or p_priority not between -1000 and 1000 then
    raise exception 'priority must be an integer from -1000 to 1000, got %', p_priority
      using errcode = '22023';
  end if;
  if p_run_timeout_ms is not null and p_run_timeout_ms <= 0 then
    raise exception 'runTimeoutMs must be a positive number of milliseconds' using errcode = '22023';
  end if;
  if p_execution_timeout_ms is not null and p_execution_timeout_ms <= 0 then
    raise exception 'executionTimeoutMs must be a positive number of milliseconds'
      using errcode = '22023';
  end if;

  if p_idempotency_key is not null then
    select run.id, run.workflow_type, run.input into existing
    from workflow_runs run
    where run.namespace_id = p_namespace_id and run.idempotency_key = p_idempotency_key
      and (run.idempotency_expires_at is null or run.idempotency_expires_at > p_now);
    if found then
      outcome := 'existing';
      run_id := existing.id;
      stored_workflow_type := existing.workflow_type;
      stored_input := existing.input;
      return next;
      return;
    end if;
    update workflow_runs run set idempotency_key = null
    where run.namespace_id = p_namespace_id and run.idempotency_key = p_idempotency_key
      and run.idempotency_expires_at <= p_now;
  end if;

  start_options := jsonb_build_object('priority', p_priority);
  if p_search_attributes is not null and p_search_attributes <> '{}'::jsonb then
    start_options := start_options || jsonb_build_object('searchAttributes', p_search_attributes);
  end if;
  if p_memo is not null then
    start_options := start_options || jsonb_build_object('memo', p_memo);
  end if;
  if p_run_timeout_ms is not null then
    start_options := start_options || jsonb_build_object('runTimeoutMs', p_run_timeout_ms);
  end if;
  if p_execution_timeout_ms is not null then
    start_options := start_options || jsonb_build_object('executionTimeoutMs', p_execution_timeout_ms);
  end if;

  if p_debounce_key is not null then
    perform pg_advisory_xact_lock(hashtext('debounce:' || p_namespace_id::text || ':' || p_debounce_key));
    select * into pending from pending_starts held
    where held.namespace_id = p_namespace_id and held.kind = 'debounce'
      and held.start_key = p_debounce_key
    for update;
    if found and pending.fire_at > p_now then
      update pending_starts held
      set workflow_type = p_workflow_type, input = input_value, queue_name = p_queue_name,
          options = start_options, start_count = held.start_count + 1, updated_at = p_now
      where held.id = pending.id
      returning * into pending;
    else
      if found then
        perform fire_pending_start(pending.id, null, null, p_version);
      end if;
      insert into pending_starts
        (namespace_id, kind, start_key, workflow_type, input, queue_name, options, fire_at,
         created_at, updated_at)
      values (p_namespace_id, 'debounce', p_debounce_key, p_workflow_type, input_value,
              p_queue_name, start_options,
              p_now + p_debounce_window_ms * interval '1 millisecond', p_now, p_now)
      returning * into pending;
    end if;
    outcome := 'pending';
    run_id := pending.id;
    pending_kind := pending.kind;
    pending_key := pending.start_key;
    pending_fire_at := pending.fire_at;
    pending_start_count := pending.start_count;
    return next;
    return;
  end if;

  if p_singleton_key is not null then
    perform pg_advisory_xact_lock(hashtext('singleton:' || p_namespace_id::text || ':' || p_singleton_key));
    select run.id into open_run from workflow_runs run
    where run.namespace_id = p_namespace_id and run.singleton_key = p_singleton_key
      and run.status = 'RUNNING'
    limit 1;
    select exists (
      select 1 from pending_starts held
      where held.namespace_id = p_namespace_id and held.kind = 'singleton'
        and held.start_key = p_singleton_key
    ) into queued;
    if open_run is not null or queued then
      if when_open = 'refuse' then
        raise exception '%', case
            when open_run is null
              then format('singleton key "%s" has queued starts waiting for a run to close', p_singleton_key)
            else format('singleton key "%s" already has the open run "%s"', p_singleton_key, open_run)
          end
          using errcode = 'DEE02', detail = coalesce(open_run::text, '');
      end if;
      insert into pending_starts
        (namespace_id, kind, start_key, workflow_type, input, queue_name, options, fire_at,
         created_at, updated_at)
      values (p_namespace_id, 'singleton', p_singleton_key, p_workflow_type, input_value,
              p_queue_name, start_options, null, p_now, p_now)
      returning * into pending;
      outcome := 'pending';
      run_id := pending.id;
      pending_kind := pending.kind;
      pending_key := pending.start_key;
      pending_fire_at := pending.fire_at;
      pending_start_count := pending.start_count;
      return next;
      return;
    end if;
  end if;

  select * into inserted from insert_run(
    p_namespace_id,
    p_workflow_type,
    input_value,
    p_idempotency_key,
    p_queue_name,
    coalesce(p_search_attributes, '{}'::jsonb),
    p_memo,
    p_priority,
    null,
    p_singleton_key,
    p_now + p_idempotency_ttl_ms * interval '1 millisecond',
    coalesce(
      p_started_payload,
      run_started_payload(p_workflow_type, input_value, p_search_attributes, p_memo)::text
    ),
    p_version,
    '{"reason":"start"}'::jsonb,
    p_traceparent
  );
  if not found then
    select run.id, run.workflow_type, run.input into existing
    from workflow_runs run
    where run.namespace_id = p_namespace_id and run.idempotency_key = p_idempotency_key;
    if not found then
      raise exception 'idempotency key "%" was taken but no run holds it', p_idempotency_key;
    end if;
    outcome := 'existing';
    run_id := existing.id;
    stored_workflow_type := existing.workflow_type;
    stored_input := existing.input;
    return next;
    return;
  end if;
  perform apply_start_timeouts(
    inserted.id, inserted.started_at, p_run_timeout_ms, p_execution_timeout_ms
  );
  outcome := 'created';
  run_id := inserted.id;
  return next;
end;
$$;

drop function start_workflow(text, jsonb, text, text, text);

create function start_workflow(
  workflow_type text,
  input jsonb default 'null'::jsonb,
  idempotency_key text default null,
  namespace text default 'default',
  queue_name text default 'default',
  idempotency_ttl_ms bigint default null,
  debounce_key text default null,
  debounce_window_ms bigint default null,
  singleton_key text default null,
  singleton_when_open text default null,
  priority integer default 0,
  start_time timestamptz default clock_timestamp()
) returns uuid
language plpgsql
set search_path from current
as $$
declare
  found_namespace_id uuid;
  started record;
  input_value jsonb := coalesce(start_workflow.input, 'null'::jsonb);
begin
  if start_workflow.workflow_type is null or start_workflow.workflow_type = '' then
    raise exception 'workflow_type must not be empty' using errcode = '22023';
  end if;

  select known.id into found_namespace_id from namespaces known
  where known.name = start_workflow.namespace;
  if found_namespace_id is null then
    insert into namespaces as known (name) values (start_workflow.namespace)
    on conflict (name) do update set name = excluded.name
    returning known.id into found_namespace_id;
  end if;

  select * into started from start_run(
    p_namespace_id => found_namespace_id,
    p_workflow_type => start_workflow.workflow_type,
    p_input => input_value,
    p_queue_name => start_workflow.queue_name,
    p_now => start_workflow.start_time,
    p_idempotency_key => start_workflow.idempotency_key,
    p_idempotency_ttl_ms => start_workflow.idempotency_ttl_ms,
    p_debounce_key => start_workflow.debounce_key,
    p_debounce_window_ms => start_workflow.debounce_window_ms,
    p_singleton_key => start_workflow.singleton_key,
    p_singleton_when_open => start_workflow.singleton_when_open,
    p_priority => start_workflow.priority
  );

  if started.outcome = 'existing'
    and (started.stored_workflow_type <> start_workflow.workflow_type
      or started.stored_input <> input_value) then
    raise exception 'idempotency key "%" already started run "%" with a different workflow type or input',
      start_workflow.idempotency_key, started.run_id
      using errcode = '23505';
  end if;
  return started.run_id;
end;
$$;
