create function tasks_planted_lock_inversion() returns trigger
language plpgsql
set search_path from current
as $$
begin
  perform pg_sleep(0.05);
  perform 1 from workflow_runs run where run.id = new.run_id for no key update;
  return new;
end;
$$;

create trigger tasks_planted_lock_inversion
  before update of state on tasks
  for each row
  when (new.task_type = 'WORKFLOW_TASK' and new.state = 'LEASED' and old.state = 'PENDING')
  execute function tasks_planted_lock_inversion();
