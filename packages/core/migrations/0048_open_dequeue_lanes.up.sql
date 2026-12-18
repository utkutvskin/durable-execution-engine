create function open_dequeue_lanes(lane_queue text, lane_task_types text[])
returns table (namespace_id uuid, task_type text)
language plpgsql
stable
rows 10
set search_path from current
as $$
#variable_conflict use_column
begin
  return query
  with recursive open_lane (namespace_id, task_type) as (
    (
      select first.namespace_id, first.task_type
      from tasks first
      where first.queue_name = lane_queue and first.state in ('PENDING', 'LEASED')
      order by first.namespace_id, first.task_type
      limit 1
    )
    union all
    select following.namespace_id, following.task_type
    from open_lane
    cross join lateral (
      select later.namespace_id, later.task_type
      from tasks later
      where later.queue_name = lane_queue and later.state in ('PENDING', 'LEASED')
        and (later.namespace_id, later.task_type) > (open_lane.namespace_id, open_lane.task_type)
      order by later.namespace_id, later.task_type
      limit 1
    ) following
  )
  select open_lane.namespace_id, open_lane.task_type
  from open_lane
  where open_lane.task_type = any (lane_task_types);
end;
$$;
