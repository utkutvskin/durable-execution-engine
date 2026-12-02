create function workflow_runs_cancel_timers_at_close()
returns trigger
language plpgsql
set search_path from current
as $$
begin
  update timers set state = 'CANCELLED', fired_at = now()
  where run_id = new.id and state = 'PENDING';
  return null;
end;
$$;

create trigger workflow_runs_cancel_timers_at_close
after update of status on workflow_runs
for each row
when (old.status = 'RUNNING' and new.status <> 'RUNNING')
execute function workflow_runs_cancel_timers_at_close();

update timers set state = 'CANCELLED', fired_at = now()
from workflow_runs run
where run.id = timers.run_id and run.status <> 'RUNNING' and timers.state = 'PENDING';
