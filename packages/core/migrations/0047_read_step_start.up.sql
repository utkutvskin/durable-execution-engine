create function read_step_start(p_run_id uuid, p_step_id text)
returns table (
  recorded boolean,
  last_attempt integer,
  heartbeat_attempt integer,
  heartbeat_details jsonb,
  heartbeat_recorded_at timestamptz,
  traceparent text
)
language sql
stable
set search_path from current
as $$
  select
    exists (
      select 1 from step_results stored
      where stored.run_id = p_run_id and stored.step_id = p_step_id
    ),
    coalesce((
      select max(attempt.attempt) from step_attempts attempt
      where attempt.run_id = p_run_id and attempt.step_id = p_step_id
    ), 0),
    beat.attempt,
    beat.details,
    beat.recorded_at,
    (select run.traceparent from workflow_runs run where run.id = p_run_id)
  from (select 1) one
  left join step_heartbeats beat on beat.run_id = p_run_id and beat.step_id = p_step_id
$$;
