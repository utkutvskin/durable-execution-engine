drop function record_workflow_task(uuid, text, bigint, text[], text[], integer, boolean);

create function record_workflow_task(
  p_run_id uuid,
  p_task_key text,
  p_expected_seq bigint,
  p_types text[],
  p_payloads text[],
  p_version integer,
  p_read_projection boolean,
  p_mark_waiting boolean default false,
  p_waiting_on text default null,
  p_sticky_worker_id text default null,
  p_sticky_until timestamptz default null,
  p_now timestamptz default null
) returns table (
  outcome text,
  first_sequence_number bigint,
  last_sequence_number bigint,
  traceparent text,
  namespace_id uuid,
  run_status text,
  run_input jsonb,
  run_result jsonb,
  run_error jsonb,
  run_closed_at timestamptz,
  projected_sequence_number bigint,
  unfolded_sequence_numbers bigint[],
  unfolded_payloads text[],
  unfolded_versions integer[],
  unfolded_created_at timestamptz[]
)
language plpgsql
set search_path from current
as $$
#variable_conflict use_column
declare
  parent_id uuid;
  current_seq bigint;
  previous record;
  event_count integer := coalesce(array_length(p_types, 1), 0);
  run_key timestamptz;
begin
  select run.parent_run_id into parent_id from workflow_runs run where run.id = p_run_id;
  if parent_id is not null then
    perform 1 from workflow_runs parent where parent.id = parent_id for update;
  end if;
  select run.status, run.traceparent, run.namespace_id, run.created_at
  into run_status, traceparent, namespace_id, run_key
  from workflow_runs run where run.id = p_run_id for update;
  select result.first_sequence_number as first, result.last_sequence_number as last
  into previous
  from workflow_task_results result
  where result.run_id = p_run_id and result.task_key = p_task_key;
  if found then
    outcome := 'duplicate';
    first_sequence_number := previous.first;
    last_sequence_number := previous.last;
    return next;
    return;
  end if;
  if run_status is not null and run_status <> 'RUNNING' then
    outcome := 'closed';
    first_sequence_number := p_expected_seq + 1;
    last_sequence_number := p_expected_seq;
    return next;
    return;
  end if;
  select greatest(
    coalesce((select max(stored.sequence_number) from run_events stored
      where stored.run_id = p_run_id and stored.run_created_at = run_key), 0),
    coalesce((select snapshot.last_sequence_number from run_snapshots snapshot where snapshot.run_id = p_run_id), 0)
  ) into current_seq;
  if current_seq <> p_expected_seq then
    raise exception using
      errcode = 'DEE01',
      message = format('concurrent append to run "%s"', p_run_id),
      detail = current_seq::text;
  end if;
  if event_count > 0 then
    insert into run_events (run_id, sequence_number, event_type, payload, event_version, run_created_at)
    select p_run_id, p_expected_seq + batch.position, batch.event_type, batch.payload::jsonb, p_version,
           run_key
    from unnest(p_types, p_payloads) with ordinality as batch (event_type, payload, position);
  end if;
  insert into workflow_task_results (run_id, task_key, first_sequence_number, last_sequence_number)
  values (p_run_id, p_task_key, p_expected_seq + 1, p_expected_seq + event_count);
  if p_mark_waiting then
    update workflow_runs run
    set waiting_on = p_waiting_on,
        recovery_count = case when event_count > 0 then 0 else run.recovery_count end
    where run.id = p_run_id;
  end if;
  if p_sticky_worker_id is not null and p_sticky_until is null then
    delete from run_stickiness sticky
    where sticky.run_id = p_run_id and sticky.worker_id = p_sticky_worker_id;
  elsif p_sticky_worker_id is not null then
    insert into run_stickiness as sticky (run_id, worker_id, expires_at, updated_at)
    values (p_run_id, p_sticky_worker_id, p_sticky_until, coalesce(p_now, now()))
    on conflict (run_id) do update
      set worker_id = case
            when sticky.worker_id = excluded.worker_id
              or sticky.expires_at <= coalesce(p_now, now()) then excluded.worker_id
            else sticky.worker_id end,
          expires_at = case
            when sticky.worker_id = excluded.worker_id
              or sticky.expires_at <= coalesce(p_now, now()) then excluded.expires_at
            else sticky.expires_at end,
          updated_at = coalesce(p_now, now());
  end if;
  outcome := 'recorded';
  first_sequence_number := p_expected_seq + 1;
  last_sequence_number := p_expected_seq + event_count;
  if p_read_projection then
    select run.status, run.input, run.result, run.error, run.closed_at, run.last_sequence_number
    into run_status, run_input, run_result, run_error, run_closed_at, projected_sequence_number
    from workflow_runs run where run.id = p_run_id;
    select array_agg(stored.sequence_number order by stored.sequence_number),
           array_agg(stored.payload::text order by stored.sequence_number),
           array_agg(stored.event_version order by stored.sequence_number),
           array_agg(stored.created_at order by stored.sequence_number)
    into unfolded_sequence_numbers, unfolded_payloads, unfolded_versions, unfolded_created_at
    from run_events stored
    where stored.run_id = p_run_id and stored.run_created_at = run_key
      and stored.sequence_number > projected_sequence_number;
  end if;
  return next;
end;
$$;
