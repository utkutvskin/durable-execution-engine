create table worker_heartbeats (
  worker_id text primary key,
  beat_at timestamptz not null,
  expires_at timestamptz not null
);

create index worker_heartbeats_expires_idx on worker_heartbeats (expires_at);

alter table worker_heartbeats set (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 50,
  autovacuum_analyze_scale_factor = 0.05
);
