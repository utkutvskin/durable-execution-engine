# Observability

Metrics, logs and health probes. Traces are in `docs/TRACING.md`.

## Endpoints

`createApiServer` serves three public `GET` endpoints that need no api key. `startOpsServer` (`wf worker --health-port`) serves the same three on a worker, and `/metrics` there can require a bearer token:

| Endpoint   | Answer                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------- |
| `/health`  | `200 {"status":"ok"}` while the process runs. It never touches a dependency.             |
| `/ready`   | `200` when `select 1` succeeds within 2 seconds, otherwise `503` with `checks.database`. |
| `/metrics` | Prometheus text format 0.0.4, or `503 metrics_unavailable` when Postgres cannot be read. |

Use `/health` for the liveness probe and `/ready` for the readiness probe. With Postgres down the process stays live and is taken out of rotation.

## Metrics

All eleven are registered by `createEngineMetrics(pool)`. The gauges and the two mirrored counters are read from Postgres on every scrape, so any process reports the whole fleet; only the latency histogram, the reclaim count and `dee_leader` are per process.

| Metric                         | Type      | Meaning                                                                                   |
| ------------------------------ | --------- | ----------------------------------------------------------------------------------------- |
| `dee_queue_depth`              | gauge     | Visible `PENDING` tasks, by `queue`.                                                      |
| `dee_task_latency_seconds`     | histogram | Seconds from a task becoming visible to the worker settling it, by `queue` and `outcome`. |
| `dee_step_retries_total`       | counter   | Failed step attempts that were scheduled for another try.                                 |
| `dee_timer_lag_seconds`        | gauge     | Age of the oldest overdue pending timer, `0` when none.                                   |
| `dee_active_workers`           | gauge     | Distinct workers that hold a task lease.                                                  |
| `dee_runs`                     | gauge     | Runs by `status`; every status is present, with `0` when empty.                           |
| `dee_tasks_quarantined`        | gauge     | Poison tasks parked by the janitor, by `queue`.                                           |
| `dee_leases_reclaimed_total`   | counter   | Leases the janitor took back in this process (needs the `recovery` option).               |
| `dee_concurrency_slots_held`   | gauge     | Concurrency slots held, by `namespace`, `scope` (`run` or `step`) and `key`.              |
| `dee_concurrency_queued_tasks` | gauge     | Due tasks of a concurrency key that hold no slot yet, by `namespace`, `scope` and `key`.  |
| `dee_leader`                   | gauge     | `1` while this engine leads the background loops of its `queue`, `0` otherwise.           |

`startEngine` feeds the histogram and the reclaim count for you: it creates the `EngineMetrics` of the process, records every settled task in `dee_task_latency_seconds` and passes its janitor's counters in as `recovery`; `dee_leader` follows its election, so the sum over the workers of one queue is `1` once a leader is elected. The API process takes no part in an election and has no `dee_leader` series. Read them from `engine.metrics`. The queues of the engine always have a `dee_queue_depth` and a `dee_tasks_quarantined` series, `0` when nothing waits. The two concurrency gauges only have a series for keys that hold a slot or have queued work, at most 100 keys (`concurrencyKeys`), the most queued first. `wf worker --health-port <port>` serves `/health`, `/ready` and `/metrics` from `engine.metrics`, so scrape every worker and the API: the latency histogram and the reclaim count are per worker process, and the API process has neither.

If you build the worker yourself from `@dee/worker/internal` (not covered by `docs/STABILITY.md`), feed the histogram from `onTaskSettled`:

```ts
import { createEngineMetrics } from "@dee/core";
import { createWorker } from "@dee/worker/internal";

const metrics = createEngineMetrics(pool, { recovery, queues: [queueName] });
createWorker({
  queue,
  queueName,
  handler,
  onTaskSettled: ({ task, outcome, latencySeconds }) =>
    metrics.observeTaskLatency(task.queueName, outcome, latencySeconds),
});
```

A worker process is not the API process: serve its registry with `startOpsServer({ health, metrics, port })` from `@dee/worker`, or pass the same `EngineMetrics` to `createApiServer` in a single-process setup.

## Logs

`createLogger()` writes one json object per line: `time`, `level`, `message`, bound fields, call fields and, inside `withCorrelationId`, `correlationId`. Errors are serialized with name, message and stack. The api handler reads `x-correlation-id` (1 to 128 characters of letters, digits and `-_.:`, otherwise a new uuid), returns it in the response header and logs `request completed` with method, path, status and duration under it.

## Dashboard

`docs/grafana/dee-overview.json` is an importable Grafana dashboard with a panel for each metric. Import it and choose the Prometheus data source. A test checks that it queries only metrics the engine exports.
