# Benchmarks

Baseline figures for a single node, the bottlenecks they exposed, and the before and after numbers of the fixes. Everything here is reproduced by three commands:

```sh
DATABASE_URL=postgres://dee:dee@localhost:5432/dee pnpm run bench
DATABASE_URL=postgres://dee:dee@localhost:5432/dee pnpm run bench:recorder
DATABASE_URL=postgres://dee:dee@localhost:5432/dee pnpm run bench:explain
```

`bench` is the benchmark of record since day 76: it runs the engine path, the one a deployment runs, and prints its throughput next to the statements per run and its latency (see [the engine path as the benchmark of record](#the-engine-path-as-the-benchmark-of-record)). Its settings are overridden through `BENCH_RUNS`, `BENCH_STEPS_PER_RUN`, `BENCH_ENGINES`, `BENCH_ENGINE_CONCURRENCY`, `BENCH_POOL_SIZE`, `BENCH_START_CONCURRENCY` and `BENCH_TIMEOUT_MS`. `bench:recorder` is the harness the sections up to day 67 measured: it records results through the recorder directly, without the engine. Its settings are `BENCH_RUNS`, `BENCH_STEPS_PER_RUN`, `BENCH_WORKERS`, `BENCH_WORKER_CONCURRENCY`, `BENCH_POOL_SIZE`, `BENCH_START_CONCURRENCY`, `BENCH_APPEND_BATCH_SIZE`, `BENCH_APPEND_RUNS` and `BENCH_APPEND_ROUNDS`. `bench:explain` seeds 100,000 runs (`BENCH_EXPLAIN_RUNS`) and prints the `EXPLAIN (ANALYZE)` summary of every hot query. The harnesses live in `packages/worker/src/bench/`.

## Environment

One machine runs everything: the benchmark process (one Node 22 process holding the starters and the workers), PostgreSQL 16 with its default configuration, 4 cores, no network between the two. The numbers show the engine's own cost per operation, not what a deployment with a remote database would see: every query there adds a network round trip, which makes the round trip counts below matter more.

## What is measured

This section and the ones up to day 67 describe the recorder path (`pnpm run bench:recorder`). The engine path has its own section below.

- **Runs started per second.** A start inserts the run row, appends `run_started` plus one `step_scheduled` per step, and enqueues a step task. 16 starters in parallel, no worker consuming.
- **Steps completed per second and end-to-end latency.** Starters and 2 workers (8 tasks in flight each) run together. A worker records each step result, records the `run_completed` workflow task result and refreshes the projection. The latency of a run is the time from the start call to the end of its handler. The starters submit as fast as they can, so the queue is always full and the latency includes the wait in the queue: it is the latency of a saturated system, and p50 is roughly the queue length divided by the throughput.
- **Events appended per second.** 16 runs append batches of 10 events, 100 batches each, through `EventStore.append`.

Each figure below is the median of 5 runs of 400 runs with 3 steps each (1,200 steps).

## Baseline and after

| Measure                     |      Before |       After |       Change |
| --------------------------- | ----------: | ----------: | -----------: |
| Runs started per second     |         859 |       1,019 |         +19% |
| Events appended per second  |      16,382 |      29,149 |         +78% |
| Append 10 events, p50 (ms)  |         8.9 |         5.2 |         -42% |
| Append 10 events, p95 (ms)  |        15.7 |         8.3 |         -47% |
| Append 10 events, p99 (ms)  |        21.7 |        10.3 |         -53% |
| Start a run, p50 / p99 (ms) | 15.7 / 82.6 | 13.6 / 73.3 |  -13% / -11% |
| Steps completed per second  |         728 |         696 | within noise |
| Run end to end p50 (ms)     |         710 |         747 | within noise |
| Run end to end p95 (ms)     |         935 |       1,057 | within noise |
| Run end to end p99 (ms)     |         960 |       1,070 | within noise |

The end-to-end rows did not improve. Over the 5 runs of each side the steps per second ranged from 679 to 797 before and from 643 to 705 after, so a small loss from the extra index maintenance on `tasks` cannot be ruled out. The saturated system is limited by the number of statements per run, not by the statements themselves (see the first bottleneck).

## Bottlenecks

### 1. One round trip per event

`appendEventsOnClient` inserted events one statement at a time, so an append of N events cost N inserts plus the sequence check. `pg_stat_statements` showed the single-event `insert into run_events` as the most called statement of a benchmark run (8,000 calls) and a CPU profile of the benchmark process put 906 ms of 3,080 ms in `writev`, the socket write of a query: the process is bound by the number of statements, not by the work Postgres does for them (Postgres spent 0.07 ms on a typical insert).

**Fix.** The events of one append are written with one `insert ... select from unnest(...)`. The sequence numbers are still assigned by the caller's `expectedSeq` and the unique constraint on `(run_id, sequence_number)` is still the final guard, so the optimistic concurrency rules and the `ConcurrencyError` behavior are unchanged. Tests assert that 25 events cost one insert statement, that 300 events with quotes and backslashes in their payloads come back in order and unchanged, and that a second batch continues without a gap.

**Result.** Appending batches of 10: 16.4k to 29.1k events per second, p50 8.9 ms to 5.2 ms. Starting a run (4 events): 859 to 1,019 runs per second. A run with a single event per append gains nothing, which is why the end-to-end workload, whose appends are single events, did not move.

### 2. The dequeue sorted every open task

`EXPLAIN ANALYZE` on 100,000 seeded runs showed the dequeue doing a bitmap scan over all visible `PENDING` and `LEASED` tasks of the queue and then a sort, because the index `tasks_queue_dequeue_idx (queue_name, visible_at)` does not cover the `order by visible_at, created_at, id`. The cost grows with the queue depth, at the moment the queue is deepest.

**Fix.** Migration `0016_hot_query_indexes` replaces that index with `tasks_queue_order_idx (queue_name, visible_at, created_at, id)` with the same partial predicate. The plan becomes an ordered index scan that stops at the `limit`.

**Result.** The dequeue with a queue of 3,300 open tasks: 4.96 ms to 0.05 ms (median of 3 plans).

### 3. The stalled run scan read every run

The janitor's stalled run query filters on `status = 'RUNNING'`, and no index covered that, so every sweep sequentially scanned `workflow_runs` (all runs ever started, 100,000 in the seed) and then, because the planner had no cheap way to look up a run's open tasks, sequentially scanned `tasks` as well.

**Fix.** The same migration adds `workflow_runs_open_idx (created_at, id) where status = 'RUNNING'` and `tasks_open_run_idx (run_id) where state in ('PENDING', 'LEASED', 'QUARANTINED')`. Both are partial, so they hold only the open runs and the open tasks and stay small however much history accumulates.

**Result.** The stalled run query over 5,000 open runs of 100,000: 245 ms to 40 to 78 ms (median of 3 plans before and after, the after plans varied between runs). What remains is the per-run `max(created_at)` over the run's events, 5,000 index lookups.

## Index review

`EXPLAIN (ANALYZE)` over the seeded data, after the migration. `pnpm run bench:explain` regenerates it. A test (`hot-queries.integration.test.ts`) fails when the dequeue sorts, when the stalled run scan reads `workflow_runs`, `tasks` or `run_events` sequentially, or when any other hot query below falls back to a sequential scan.

| Query                        | Before (ms) |  After (ms) | Plan after                                          |
| ---------------------------- | ----------: | ----------: | --------------------------------------------------- |
| dequeue                      |        4.96 |        0.05 | index scan in order, no sort                        |
| stalled runs                 |         245 |     40 - 78 | open run index, open task index                     |
| reclaim expired leases       | 2.31 - 5.02 | 2.69 - 2.90 | index scan on `tasks_leased_expiry_idx`             |
| due timers                   |        0.03 |        0.03 | index scan on `timers_due_idx`                      |
| queue depth gauge            |        2.27 |        2.29 | bitmap scan on the dequeue index                    |
| active workers gauge         | 1.30 - 2.08 | 1.30 - 1.45 | index scan on the leased index                      |
| list runs                    |        0.03 |        0.03 | index scan on `workflow_runs_namespace_started_idx` |
| read history, sequence check |        0.04 |        0.04 | `run_events_run_id_sequence_number_key`             |

Reviewed and left alone: the history read and the sequence check are index lookups of well under a millisecond. The reclaim query and the two gauges touch every leased or pending task by design and cost 1 to 3 ms with 3,300 open tasks.

## Tuning the pool and the batch size

The worker takes every free slot on each poll, so its dequeue batch size is its concurrency. Over 1 to 4 workers, 4 to 32 tasks in flight each and pools of 10 to 64 connections on this machine, the end-to-end throughput stayed between 580 and 760 steps per second with no setting clearly ahead: the benchmark process is limited by the statements it issues (the profile above), and a larger pool or more concurrency only adds waiting. The defaults stay: the pool of the benchmark is 20 for 16 tasks in flight, which leaves headroom for the heartbeat, the starters and the projection refresh. With the database on another host the balance changes, since a task waiting on a round trip leaves its connection idle; raise concurrency before the pool size, and keep the pool at least as large as the tasks in flight plus a few.

## Sticky routing with three workers

`pnpm run bench:sticky` starts three `startEngine` instances on one fresh schema, runs 60 workflows of 4 sequential steps through them and counts, per decision, whether it advanced a cached live session or replayed the history from the top. The first decision of a run cannot hit the cache, so the hit rate is taken over the decisions after it (`BENCH_ENGINES`, `BENCH_RUNS` and `BENCH_STICKY=off` change the setup).

| Sticky routing | Engines | Decisions after the first | Cache hits | Hit rate |
| -------------- | ------: | ------------------------: | ---------: | -------: |
| on             |       3 |                       240 |        240 |  100.0 % |
| off            |       3 |                       240 |        139 |   57.9 % |

With routing on, an engine claims a run after every decision that leaves it open and the other engines skip that run's workflow tasks; the decisions were still shared between the engines (110, 95 and 95). With routing off, a run's tasks land on any engine and a hit needs the same engine twice in a row. The test `sticky-bench.integration.test.ts` asserts a hit rate above 80 percent with routing on and below 85 percent with routing off. The figures come from one run on the machine of the other tables; the "off" figure varies from run to run.

## Visibility queries over 100,000 runs

```sh
DATABASE_URL=postgres://dee:dee@localhost:5432/dee pnpm run bench:visibility
```

seeds 100,000 runs of one namespace (`BENCH_VISIBILITY_RUNS`), one started per second going back from now, each with the search attributes `customerId` (997 customers), `amount` (0 to 999), `region` and `vip` (one run in 50); one run in 20 failed and one in 20 is open. It sends the statement `GET /v1/runs?query=...` sends (the namespace condition, the compiled query, the newest first page of 50 plus one) and prints its `EXPLAIN (ANALYZE)` plan and the median and slowest wall time of 20 executions (`BENCH_VISIBILITY_ROUNDS`), measured from the Node process, on the machine of the other tables. Migration `0024_search_attributes` adds the GIN index `workflow_runs_search_attributes_idx (search_attributes jsonb_path_ops)` and `workflow_runs_namespace_status_started_idx (namespace_id, status, started_at desc, id desc)`; `workflow_runs_namespace_started_idx` came with migration 0012.

| Query                                                                   | Rows | Execution (ms) | Median wall (ms) | Slowest wall (ms) | Plan                                                  |
| ----------------------------------------------------------------------- | ---: | -------------: | ---------------: | ----------------: | ----------------------------------------------------- |
| `status = 'FAILED' and customerId = 'c-1' and startedAt > '<12 h ago>'` |    2 |           4.78 |             4.18 |              8.47 | BitmapAnd of the status index and the GIN index, Sort |
| `customerId = 'c-17'`                                                   |   51 |           4.31 |             5.70 |              6.35 | GIN Bitmap Index Scan, Sort                           |
| `customerId = 'nobody'`                                                 |    0 |           4.75 |             4.74 |              5.25 | GIN Bitmap Index Scan                                 |
| `status = 'FAILED' and amount > 900`                                    |   51 |           1.38 |             1.76 |              2.34 | Index Scan on the status index, filter                |
| `vip = true or customerId = 'c-3'`                                      |   51 |           2.39 |             3.04 |              3.40 | Index Scan on the namespace index, filter             |
| `amount > 998`                                                          |   51 |          62.16 |            35.62 |             66.01 | Index Scan on the namespace index, filter             |

Every query answers in under 100 ms, the example of the backlog in under 10 ms. The plan of that example:

```
Limit (actual time=4.816..4.818 rows=2 loops=1)
  ->  Sort (actual time=4.815..4.816 rows=2 loops=1)
        Sort Key: started_at DESC, id DESC
        Sort Method: quicksort  Memory: 25kB
        ->  Bitmap Heap Scan on workflow_runs (actual time=4.805..4.809 rows=2 loops=1)
              Recheck Cond: ((namespace_id = '80aab532-...'::uuid) AND (status = 'FAILED'::text) AND (started_at > '2026-11-14 21:34:35.483+00'::timestamp with time zone) AND (search_attributes @> '{"customerId": "c-1"}'::jsonb))
              Heap Blocks: exact=2
              ->  BitmapAnd (actual time=4.792..4.793 rows=0 loops=1)
                    ->  Bitmap Index Scan on workflow_runs_namespace_status_started_idx (actual time=0.364..0.364 rows=2159 loops=1)
                          Index Cond: ((namespace_id = '80aab532-...'::uuid) AND (status = 'FAILED'::text) AND (started_at > '2026-11-14 21:34:35.483+00'::timestamp with time zone))
                    ->  Bitmap Index Scan on workflow_runs_search_attributes_idx (actual time=4.367..4.367 rows=101 loops=1)
                          Index Cond: (search_attributes @> '{"customerId": "c-1"}'::jsonb)
Planning Time: 0.153 ms
Execution Time: 4.844 ms
```

and of the slowest, a range on an attribute no index covers:

```
Limit (actual time=0.576..33.265 rows=51 loops=1)
  ->  Index Scan using workflow_runs_namespace_started_idx on workflow_runs (actual time=0.576..33.254 rows=51 loops=1)
        Index Cond: (namespace_id = '80aab532-...'::uuid)
        Filter: (CASE WHEN (jsonb_typeof((search_attributes -> 'amount'::text)) = 'number'::text) THEN ((search_attributes ->> 'amount'::text))::numeric ELSE NULL::numeric END > '998'::numeric)
        Rows Removed by Filter: 50806
Planning Time: 0.140 ms
Execution Time: 33.291 ms
```

Equality on an attribute (`@>`) is served by the GIN index; an ordering on an attribute is not indexed and is evaluated while walking the namespace or status index newest first, so its cost grows with how many runs it has to skip before it fills a page: `amount > 998` matches one run in 1,000 and reads about 51,000. A query that matches nothing with only such a filter reads the whole namespace; that is the case to watch, and typed expression indexes per attribute are the fix (`docs/DEFERRED.md`). The test `visibility-queries.integration.test.ts` (20,000 runs) fails when any of these queries reads `workflow_runs` sequentially, when attribute equality stops using the GIN index or the range stops using the status index.

## Fewer statements per run

Day 28 left the saturated system bound by the number of statements per run. By day 52 the benchmark's three-step run cost 55 statements: the run row, an append in its own transaction (`begin`, the sequence read, the insert, `commit`) and the task; the pause read and the dequeue; eight per step result (`begin`, the run lock, the result check, the result insert, the sequence read twice, the event insert, `commit`); the history read; fifteen to record and close the run; six to refresh the projection, and the ack. The hot paths are now SQL functions called as one statement each (migration 0030, ADR-0063), and the same run costs 14:

| Part of the run                             | Before |  After |
| ------------------------------------------- | -----: | -----: |
| Start (run row, events, task)               |      6 |      3 |
| Pause read and dequeue                      |      2 |      2 |
| Three step results                          |     24 |      3 |
| History read                                |      1 |      1 |
| Record `run_completed` and close the run    |     15 |      4 |
| Refresh the projection (already up to date) |      6 |      1 |
| Ack                                         |      1 |      1 |
| **Total**                                   | **55** | **14** |

`packages/worker/src/bench/statements.integration.test.ts` runs exactly that run through the harness's own `startBenchRun` and `completeBenchRun` on a pool that records every statement and fails above 15. A second test counts a three-step workflow on the real engine, started through the run service, with its polls left out: 150 statements before and 86 after, including one tick of the engine's loops and its shutdown; it fails above 90. What the engine still spends is in `docs/DEFERRED.md`.

Each figure is the median of 5 runs of the default benchmark (400 runs of 3 steps), measured on the same machine before and after, with nothing else running:

| Measure                     |      Before |      After |     Change |
| --------------------------- | ----------: | ---------: | ---------: |
| Runs started per second     |         964 |      1,254 |       +30% |
| Steps completed per second  |         592 |      1,070 |       +81% |
| Events appended per second  |      29,412 |     57,342 |       +95% |
| Start a run, p50 / p99 (ms) | 13.6 / 74.5 | 9.7 / 70.2 | -29% / -6% |
| Run end to end p50 (ms)     |         864 |        463 |       -46% |
| Run end to end p95 (ms)     |       1,332 |        592 |       -56% |
| Run end to end p99 (ms)     |       1,372 |        602 |       -56% |
| Append 10 events, p50 (ms)  |         4.7 |        2.6 |       -45% |
| Append 10 events, p95 (ms)  |         8.1 |        4.8 |       -41% |
| Append 10 events, p99 (ms)  |        16.0 |        6.1 |       -62% |

Over the 5 runs of each side the steps per second ranged from 554 to 663 before and from 995 to 1,130 after, so the ranges do not overlap. The append rows improved because an append is one statement instead of four, the end-to-end rows because a run costs a quarter of the statements. The start rows improved less: the benchmark's start still writes the run row, its events and its task in three statements, while the engine's own start (`insert_run`) is one.

Three more changes of the same day are not exercised by this benchmark, which records results directly and never heartbeats: a run has at most one pending workflow task, so a fan-out of step results causes one decision instead of one per result (migration 0031); a worker sends the acks and the heartbeats of one event loop turn as one statement each; and a heartbeat writes `lease_extended_until`, a column no index covers, so it is a HOT update (migration 0032; `lease-heartbeat.test.ts` reads `n_tup_hot_upd` and sees 10 HOT updates for 10 heartbeats and none for 10 updates of `visible_at`). The same migration gives `tasks`, `timers` and `run_stickiness` a lower `fillfactor`, so a page has room for the new version of a row, and autovacuum thresholds that vacuum these small, hot tables after a few hundred dead rows instead of after a fifth of the table.

## Wake-ups on an idle queue

An idle worker waits out its empty-poll backoff before it looks again: the engine polls after 50 ms, doubles the wait after every empty poll and stops at 500 ms. A run started on an idle engine waits for two of those polls, one for its first workflow task and one for the step task that decision enqueues. With `wakeups: true` (ADR-0064) the engine listens for the notification the `tasks` insert trigger sends when the inserting session has `dee.notify_wakeups` on, and its workers poll at once; a decision that recorded events also wakes the engine's own step pool.

`pnpm run bench:wakeup` starts one-step runs through the run service on an engine with the default poll settings, one at a time, waits 1.5 s before each start so the workers have backed off to 500 ms, and measures from the start call to the step handler starting. 40 samples per side (`BENCH_WAKEUP_SAMPLES`, `BENCH_WAKEUP_IDLE_MS`), same machine:

| Wake-ups      | p50 (ms) | p95 (ms) | Max (ms) |
| ------------- | -------: | -------: | -------: |
| off (polling) |    519.8 |    715.9 |    792.6 |
| on            |     14.3 |     22.3 |     31.8 |

A second run gave 723.1 / 729.5 / 793.0 without and 13.7 / 19.2 / 26.0 with wake-ups. What remains is the work itself: about 2 ms for the start, 6 ms to lease and decide the workflow task, and 5 to 8 ms to lease the step task and call its handler. `packages/worker/src/bench/wakeup-latency.integration.test.ts` measures 20 samples with wake-ups on an engine polling every 500 ms and fails when the p50 is 100 ms or more, a fifth of one poll wait; a second test checks that the same engine without wake-ups takes longer than 20 ms. The 20 ms target is checked by `pnpm run bench:wakeup` on a quiet machine, not by the test suite: the first CI run of the suite, with every test file running in parallel on a shared runner, measured a p50 of 35.7 ms with wake-ups, so a 20 ms assertion there would fail on runner load rather than on the engine.

## 10,000 timers due at once

The timer scheduler fired one timer per transaction, about six statements each. It now fires a batch of due timers (up to `batchSize`, default 100) in one transaction of eight statements: the due timers, the runs with their current sequence numbers, one insert for every `timer_fired` event, one update for the timers, one insert for the workflow tasks and their ids. A run timeout timer still gets a transaction of its own and ends a batch. `packages/core/src/timers/batched-timers.test.ts` seeds 10,000 runs with a timer each, all due, lets three schedulers race over them with batches of 250, and checks that every timer was fired once, that every run has exactly one `timer_fired` event and one workflow task, and that a batch of 100 costs at most 8 statements.

On day 87 that test took 11 to 18 s for its file and 2.8 to 4.0 s for the 10,000 timers once migration 0051 was in place. Before it, `enqueue_workflow_task` kept a plan made while `tasks` was empty and read every open task of the queue on each call: batches of 250 grew from 54 ms to about 500 ms over 10,000 timers. With the lookup planned on every call the batches stay level (ADR-0097). One call costs about 0.1 ms more on a table with statistics (0.42 to 0.56 ms before, 0.53 to 0.67 ms after, one client, 3,000 calls per measurement).

## `tasks` over 30 minutes

`pnpm run bench:growth` keeps 32 three-step runs in flight on one engine for 30 minutes (`BENCH_GROWTH_MINUTES`), starting a run whenever one completes, with the retention loop moving finished tasks after 5 s and purging closed runs after 60 s (`BENCH_GROWTH_RETENTION=off` turns it off), and reads the size of `tasks` once a minute. Selected minutes of one run, same machine:

| Minute | Runs completed | `tasks` rows | `tasks` size (MB) | `task_history` rows |
| -----: | -------------: | -----------: | ----------------: | ------------------: |
|      1 |          2,990 |        2,141 |             16.17 |              18,949 |
|      5 |         16,818 |        2,357 |             32.38 |              21,978 |
|     10 |         33,444 |        1,588 |             38.24 |              21,357 |
|     15 |         50,297 |        2,282 |             39.88 |              21,920 |
|     20 |         67,284 |        2,383 |             40.09 |              22,085 |
|     25 |         83,871 |        2,312 |             37.93 |              20,873 |
|     30 |         99,725 |        1,966 |             37.36 |              20,626 |

About 700,000 tasks went through `tasks` in the 30 minutes; it held between 1,588 and 2,837 rows at every reading, the completions of the last few seconds, and its size on disk settled near 38 to 40 MB after the first ten minutes as autovacuum reused the freed pages. `task_history` stayed near 21,000 rows because the purge removes closed runs after 60 s. Throughput held at about 3,300 runs a minute from start to end. The first attempt of this benchmark stalled after one minute, at under 50 runs a minute, because the dequeue's estimated cost had crossed `jit_above_cost` (ADR-0065, migration 0036). `packages/worker/src/bench/table-growth.integration.test.ts` runs the same workload for 250 runs in the test suite and checks that `tasks` stays under a fixed bound with retention on and grows with every run with it off.

## Partitioned history

Migration 0037 partitions `run_events` by the day each run was created (ADR-0066). The default benchmark (400 runs of 3 steps) was run 10 times on each side, alternating between a checkout of the commit before the migration and this one, in two rounds of 5 with the order reversed in the second, because this machine drifts by about 10 percent over a few minutes. Medians of the 10 runs:

| Measure                     |      Before |       After |    Change |
| --------------------------- | ----------: | ----------: | --------: |
| Runs started per second     |       1,106 |       1,097 |       -1% |
| Steps completed per second  |         895 |         900 |       +1% |
| Events appended per second  |      43,338 |      54,029 |      +25% |
| Start a run, p50 / p99 (ms) | 11.8 / 79.9 | 11.6 / 74.6 | -1% / -7% |
| Run end to end p50 (ms)     |         583 |         586 |       +1% |
| Run end to end p95 (ms)     |         684 |         731 |       +7% |
| Run end to end p99 (ms)     |         695 |         751 |       +8% |
| Append 10 events, p50 (ms)  |         3.2 |         2.7 |      -17% |
| Append 10 events, p95 (ms)  |         6.2 |         5.2 |      -15% |
| Append 10 events, p99 (ms)  |         8.2 |         6.8 |      -18% |

Steps per second ranged from 878 to 978 before and from 820 to 958 after, and the end-to-end p95 from 640 to 753 before and from 652 to 784 after, so the ranges overlap on every row except the appends, which are faster because `run_events` no longer has a foreign key to check on every insert. The tail of the end-to-end latency is the one row that moved the wrong way, by less than the spread of either side.

The first version of the migration was clearly slower: 808 steps per second against 890 in an alternating run of 5, and a run took 644 ms end to end at the median instead of 580. A micro benchmark of 3,000 executions per statement showed why: an ad hoc read of one run's history went from 164 to 553 microseconds, because the planner could not prune partitions for a key that comes from a subquery and planned every partition on every call, while the hot path functions, whose plans are cached, had become faster. The history read and the sequence read are now SQL functions too (`read_run_events`, `run_event_sequence`), and the same micro benchmark reads a history in 151 microseconds and the sequence in 133, against 180 and 221 before the migration.

`packages/worker/src/bench/hot-queries.integration.test.ts` still finds no sequential scan that runs in the history and sequence reads over 20,000 runs; the plan lists the empty partitions, which are never executed, so the test now counts only scans that ran.

## v0.1.1 against v0.2.0

Re-run for the v0.2.0 release on the same machine: the default benchmark (400 runs of 3 steps), 10 times on each side, alternating between a checkout of the v0.1.1 release commit (`b26e5d9`, its own `pnpm run bench`) and the v0.2.0 tree, in two rounds of 5 with the order reversed in the second. Medians of the 10 runs:

| Measure                     |     v0.1.1 |     v0.2.0 |      Change |
| --------------------------- | ---------: | ---------: | ----------: |
| Runs started per second     |      1,458 |      1,570 |         +8% |
| Steps completed per second  |        940 |      1,291 |        +37% |
| Events appended per second  |     42,905 |     83,551 |        +95% |
| Start a run, p50 / p99 (ms) | 9.1 / 50.3 | 7.9 / 56.7 | -13% / +13% |
| Run end to end p50 (ms)     |        512 |        394 |        -23% |
| Run end to end p95 (ms)     |        792 |        480 |        -39% |
| Run end to end p99 (ms)     |        810 |        491 |        -39% |
| Append 10 events, p50 (ms)  |        3.5 |        1.7 |        -51% |
| Append 10 events, p95 (ms)  |        5.8 |        3.3 |        -44% |
| Append 10 events, p99 (ms)  |        7.4 |        4.4 |        -41% |

The ranges do not overlap on the rows that moved most: steps per second ranged from 851 to 1,108 on v0.1.1 and from 1,141 to 1,441 on v0.2.0, the end-to-end p95 from 646 to 876 ms against 428 to 556 ms, and events appended per second from 36,829 to 49,306 against 75,057 to 96,478. The gains come from the hot path functions and the single pending workflow task (ADR-0063) and the append without a foreign key check (ADR-0066). The start rows overlap: runs started per second ranged from 1,056 to 1,655 against 1,139 to 1,864, and the p99 of a start from 43 to 67 ms against 42 to 68 ms, so the start did not measurably change.

The chaos suite was re-run on the same tree for the release: 170 repetitions across the 17 scenario runs, 0 invariant violations (`docs/CHAOS_REPORT.md`), and the nightly run with 30 repetitions on the day 59 commit was green.

## v0.2.0 against week 1 of v0.3

Re-run on day 67, after week 1 fenced step results by lease (migration 0043), moved the waiting marker and the sticky claim into `record_workflow_task` (migrations 0041 and 0042) and changed the lock order of the timer scheduler (migration 0040). Same method as for v0.2.0: the default benchmark (400 runs of 3 steps), 10 times on each side, alternating between a checkout of the day 60 commit (`fae84a1`) and the day 67 tree, in two rounds of 5 with the order reversed in the second. Medians of the 10 runs:

| Measure                     |     v0.2.0 |     day 67 |       Change |
| --------------------------- | ---------: | ---------: | -----------: |
| Runs started per second     |      1,808 |      1,740 | within noise |
| Steps completed per second  |      1,445 |      1,395 | within noise |
| Events appended per second  |     94,855 |     99,765 | within noise |
| Start a run, p50 / p99 (ms) | 7.2 / 47.5 | 7.3 / 45.6 | within noise |
| Run end to end p50 (ms)     |        360 |        372 | within noise |
| Run end to end p95 (ms)     |        437 |        444 | within noise |
| Run end to end p99 (ms)     |        442 |        452 | within noise |
| Append 10 events, p50 (ms)  |        1.5 |        1.4 | within noise |
| Append 10 events, p95 (ms)  |        2.9 |        2.8 | within noise |
| Append 10 events, p99 (ms)  |        3.7 |        3.9 | within noise |

Every row's ranges overlap: steps per second ranged from 1,382 to 1,516 on v0.2.0 and from 1,299 to 1,474 on day 67, the end-to-end p95 from 408 to 468 ms against 425 to 501 ms, and runs started per second from 1,334 to 1,940 against 1,616 to 1,895. The medians of the step and end-to-end rows moved by 3 to 4%, so a small cost of the lease fence in `record_step_result`, which now locks the delivery's task as well as the run, cannot be ruled out, but it does not show above the spread. The figures are higher than in the section above because this machine is faster, not because the code changed: both sides ran here.

The statement counts of `packages/worker/src/bench/statements.integration.test.ts` were read on both trees. The harness's three-step run costs 15 statements on both (its limit is 15). The engine's three-step workflow, with one loop tick and the shutdown, went from 88 on v0.2.0 to 82 on day 67 (limit 90): the decision now writes the waiting marker and the sticky claim inside `record_workflow_task` instead of in statements of their own.

The chaos suite was re-run on the same tree with 30 repetitions per scenario: 510 repetitions across the 17 scenario runs, 0 invariant violations (`docs/CHAOS_REPORT.md`).

## The engine path as the benchmark of record

Up to day 75 every throughput figure in this file came from the recorder path: one step task carries the whole run, and the worker records each step result and the closing decision through `ResultRecorder` itself. No workflow code runs, no decision is replayed and no task is enqueued between steps, so the path is far cheaper than what a deployment runs. Since day 76 `pnpm run bench` measures the engine path (`packages/worker/src/bench/engine-bench.ts`): runs of a three-step workflow are started through `createRunService().startRun`, 16 at a time, while two `startEngine` instances with a concurrency of 8 (8 workflow tasks and 8 step tasks in flight each) decide them and run their steps. All share one pool of 20 connections. A run's latency is the time from its start call to the decision that completes it. Every statement is counted through a recording pool, and the table prints the total per run next to the throughput, once with every statement and once without the polls (the dequeue and the pause read before it, which an engine sends whether or not work is waiting).

The same day folds the reads before a step. A step delivery read its recorded result, its last attempt, its last heartbeat and the run's `traceparent` in four statements; migration 0047 adds `read_step_start`, which returns all four in one call (`packages/core/src/retry/step-start.ts`). Each figure below is the median of 5 runs of the default engine benchmark (400 runs of 3 steps) on the machine of the sections above, before and after the fold, with nothing else running:

| Measure                           |      Before |       After |       Change |
| --------------------------------- | ----------: | ----------: | -----------: |
| Runs completed per second         |        81.5 |        84.0 |          +3% |
| Steps completed per second        |       244.5 |       252.0 |          +3% |
| Statements per run, all           |        68.7 |        59.6 |         -13% |
| Statements per run, without polls |        61.9 |        52.7 |         -15% |
| Start a run, p50 / p99 (ms)       | 20.4 / 91.3 | 20.2 / 92.1 | within noise |
| Run end to end p50 (ms)           |       4,257 |       4,120 |          -3% |
| Run end to end p95 (ms)           |       4,334 |       4,193 |          -3% |
| Run end to end p99 (ms)           |       4,343 |       4,203 |          -3% |

The statement counts barely vary: without polls they ranged from 61.8 to 62.0 per run before and from 52.6 to 52.8 after, which is the 9 statements of three steps that no longer read four times. Runs per second ranged from 77.4 to 81.7 before and from 82.9 to 89.4 after, so the ranges do not overlap, but the gain is small: the engine path is not bound by those reads alone. For comparison, one run of `pnpm run bench:recorder` on the same tree completed 304 runs (913 steps) per second with an end-to-end p95 of 702 ms. The engine path costs about 3.6 times as much per run.

The end-to-end percentiles lie within 100 ms of each other and close to the total elapsed time. That is the shape of a saturated first-in, first-out queue, not a stall: each run needs four decisions and three steps, each a task at the back of a queue that holds every other run's next task, so every run completes in the last few hundred milliseconds. The latency of a run under this load is the time to drain the whole workload, and only the throughput and the statement counts compare across changes.

`packages/worker/src/bench/statements.integration.test.ts` counts the statements of one three-step engine run with one loop tick and the shutdown: 83 before the fold and 74 after, against a limit lowered from 90 to 80. A second test fails when an engine run reads a step's result, attempts, heartbeat or trace context outside `read_step_start`, and expects exactly one `read_step_start` per step.

## Forty statements

Day 77 sets a three-step engine run a budget of 40 statements. The statement log of one run showed three kinds of statement that changed nothing. The worker acked every step task after its handler, although `record_step_result` had already completed the task under its lease; a step handler now marks its task settled (`TaskContext.markSettled`) and the worker sends no second ack. Every suspended decision healed the tasks of its open steps in a transaction of four statements (`begin`, an advisory lock, the insert, `commit`), although the recorder had just inserted the tasks of the steps it scheduled; the check now covers only steps an earlier decision scheduled. And the waiting marker read the run's dead letters whenever a step was open; it now reads them only when every open step was scheduled before the decision, since a step scheduled by it cannot be dead-lettered yet (ADR-0087). The first item of the day's scope, one write for the waiting marker and the sticky claim, was already done on day 67: both are parameters of `record_workflow_task` (ADR-0074).

Each figure below is the median of 5 runs of the default engine benchmark (400 runs of 3 steps), on the tree of day 76 and on this one, alternating, with nothing else running:

| Measure                           |      Before |       After |       Change |
| --------------------------------- | ----------: | ----------: | -----------: |
| Runs completed per second         |        77.8 |        89.2 |         +15% |
| Steps completed per second        |       233.4 |       267.5 |         +15% |
| Statements per run, all           |        59.5 |        41.3 |         -31% |
| Statements per run, without polls |        52.8 |        35.3 |         -33% |
| Start a run, p50 / p95 (ms)       | 21.1 / 40.8 | 21.9 / 43.7 | within noise |
| Run end to end p50 (ms)           |       4,399 |       3,743 |         -15% |
| Run end to end p95 (ms)           |       4,505 |       3,812 |         -15% |
| Run end to end p99 (ms)           |       4,517 |       3,835 |         -15% |

Runs per second ranged from 72.0 to 82.2 before and from 83.8 to 96.1 after, so the ranges do not overlap. The statements without polls ranged from 52.7 to 52.8 before and from 35.2 to 35.3 after: the 18 statements of one run that are gone are three acks, three heal transactions of four statements and three dead letter reads. The before figures are a little lower than day 76's 84.0 runs per second on the same tree, which is the spread of this machine between sessions, not a change. The end-to-end percentiles are still the drain time of a saturated queue (see the previous section), so they move with the throughput.

`packages/worker/src/bench/run-statements.integration.test.ts` runs one three-step workflow through the engine's task handler and a worker, without the engine's loops, and counts every statement besides the polls: 54 before and 36 after, and it fails above 40. Three more tests fail when a step task is acked a second time, when a decision checks a step task it scheduled itself and when the dead letters are read for such a step; a fifth runs a fan-out whose second step outlives the first and expects the second decision to heal and read once. The engine test of `statements.integration.test.ts`, with one loop tick and the shutdown, went from 74 to 56 and its limit from 80 to 60.

## An empty poll over 1,000 namespaces

Up to day 77 the dequeue built its lanes from every row of `namespaces`, crossed with both task types, and probed two indexes per lane: `tasks_lane_turn_idx` for the lane's last lease and `tasks_fair_dequeue_idx` for its next task. A poll of an empty queue paid those probes for every namespace, used or not (review finding R9). Since day 78 the lanes come from `open_dequeue_lanes(queue, task_types)` (migration 0048), which walks `tasks_fair_dequeue_idx`, the partial index of pending and leased tasks, one namespace and task type at a time, so only the lanes with an open task in the queue are probed (ADR-0088).

`pnpm run bench:empty-poll` (`packages/worker/src/bench/empty-poll.ts`) gives a queue 5 active namespaces whose only task becomes visible in an hour, so every poll comes back empty, and adds idle namespaces up to 10, 100 and 1,000. Each idle namespace has a run and a completed step task in the queue, as a namespace that used it once would. At each count it times 500 whole `dequeue` calls (the pause read and the dequeue statement) after 20 warm-up calls, and reads the shared buffers of the dequeue statement from `EXPLAIN (ANALYZE, BUFFERS)`, on the second of two runs on one connection. Each figure below is the median of 5 runs, on day 77's tree and on this one, alternating, with nothing else running:

| Namespaces | Buffers, before | Buffers, after | p50 before (ms) | p50 after (ms) | p95 before (ms) | p95 after (ms) |
| ---------: | --------------: | -------------: | --------------: | -------------: | --------------: | -------------: |
|         10 |              22 |             12 |            3.06 |           3.08 |            4.54 |           4.17 |
|        100 |             203 |             14 |            2.93 |           2.99 |            3.90 |           3.92 |
|      1,000 |           2,014 |             13 |            4.38 |           2.94 |            6.27 |           3.87 |

The buffer counts were the same in all 5 runs. Before, they grew by two per namespace; after, they stay between 12 and 14 from 10 to 1,000 namespaces. The p50 at 1,000 namespaces ranged from 4.18 to 4.72 ms before and from 2.77 to 3.02 ms after. At 10 and 100 namespaces the wall time of a poll is two round trips and the planning of the dequeue, which the change does not touch, so the times there are within noise.

The first version of `open_dequeue_lanes` was an SQL function. Postgres 16 plans an SQL function that it cannot inline each time the calling statement runs, and in the same alternating comparison that cost about 0.5 ms per poll at 10 namespaces (p50 3.71 ms against 3.23 before and 3.27 for plpgsql) and 18 to 20 buffers. The function is plpgsql, which keeps its plan for the session.

`packages/core/src/queue/empty-poll-cost.test.ts` fails when an empty poll of the dequeue statement reads more than 10 buffers more with 1,000 mostly idle namespaces than with 10: it read 22 and 2,009 before and reads 18 and 19 after (committed as `it.fails` in `b17460d`; its idle namespaces also hold a completed workflow task, hence the different counts). The `EXPLAIN` tests of `dequeue-cost.test.ts` and `pauses.test.ts` pass unchanged, and `dequeue-open-lanes.test.ts` fails when the dequeue plan reads `namespaces` again.

The engine benchmark has one namespace, where the walk makes three index probes against the one row of `namespaces` the old list read. Two series of 4 alternating runs each gave 92.1 runs per second before and 90.7 after (the SQL version; ranges 92.0 to 99.9 and 90.0 to 91.8), then 88.7 before and 84.3 after (plpgsql; ranges 86.5 to 89.4 and 84.0 to 91.7). The ranges overlap, but both medians are lower, so the change may cost the one-namespace engine path a few percent; see the next section. Statements per run without polls stayed between 35.3 and 35.5 on both trees.

## A remote Postgres

Every section above measures a database without a network in between. `pnpm run bench:latency` (`packages/worker/src/bench/latency-bench.ts`) runs the engine benchmark (400 runs of 3 steps, two engines with a concurrency of 8, one pool of 20 connections) against the Postgres `DATABASE_URL` names, once directly and once per distance through a TCP proxy that holds every chunk for a fixed delay in each direction. The proxy runs on a thread of its own, so it does not wait for the event loop of the engines, and a burst is delayed once, not once per chunk. For the figures here Postgres ran in a container of its own with the default configuration:

```sh
docker run -d --name dee-bench-pg -e POSTGRES_USER=dee -e POSTGRES_PASSWORD=dee -e POSTGRES_DB=dee -p 5433:5432 postgres:16
DATABASE_URL=postgres://dee:dee@localhost:5433/dee pnpm run bench:latency
```

`BENCH_LATENCY_DELAYS_MS` (`0,1,2,5`), `BENCH_LATENCY_REPETITIONS` (5), `BENCH_RUNS` and `BENCH_POOL_SIZE` change the settings. The distances take turns, so a drift of the machine reaches all of them. Each figure is the median of 5 repetitions with nothing else running. The round trip is the measured p50 of a `select 1` on an idle connection: the delays are timers, so it is a little more than twice the delay, and it is the column to compare with a real network.

| Added delay, each way | Round trip p50 (ms) | Runs/s |          Range | Statements per run | Start p50 (ms) | End to end p50 (ms) | End to end p95 (ms) |
| --------------------- | ------------------: | -----: | -------------: | -----------------: | -------------: | ------------------: | ------------------: |
| none (direct)         |                0.09 |  129.2 | 113.7 to 142.5 |               35.5 |           14.0 |               2,579 |               2,730 |
| 0 ms (proxy only)     |                0.14 |  126.1 | 122.8 to 134.1 |               35.5 |           14.5 |               2,675 |               2,771 |
| 1 ms                  |                2.44 |   87.9 |   83.3 to 90.0 |               35.7 |           18.1 |               3,787 |               4,020 |
| 2 ms                  |                4.47 |   64.9 |   63.0 to 65.6 |               35.7 |           23.2 |               5,139 |               5,510 |
| 5 ms                  |               10.62 |   32.3 |   32.2 to 32.5 |               36.1 |           41.9 |              10,201 |              11,134 |

The proxy itself costs nothing that shows above the spread. A round trip of 2.4 ms costs 32% of the direct throughput, 4.5 ms half of it and 10.6 ms three quarters. The statements per run (without polls) stay the same, so what grows is the price of each one. The end-to-end figures are again the drain time of a saturated queue, not the latency of a single run.

More connections do not buy it back. The same benchmark with a pool of 60 (`BENCH_POOL_SIZE=60 BENCH_LATENCY_DELAYS_MS=1,5`) completed 126.8 runs per second directly, 84.6 at 1 ms and 32.8 at 5 ms; only the start call got faster (25.8 ms against 41.9 at 5 ms), because it no longer waits for a connection. At 10.6 ms, 32.3 runs per second of 36 statements are about 12 statements in flight on average, fewer than the 20 connections, so the pool was not the limit there. That leaves the statements a task sends one after another, times the tasks in flight, as the likely limit; a higher engine concurrency was not measured.

This is one machine with a delay added: it has no packet loss, no jitter and no bandwidth limit, and the benchmark, the proxy and Postgres share 4 cores.

## v0.2.0 against v0.3.0

Run on day 90, for the v0.3.0 release, after the chaos suite had finished and with nothing else running on the machine: 10 runs per side and benchmark, alternating between a checkout of the v0.2.0 release commit (`b9f7057`) and the day 90 tree (`2e3644e`), in two rounds of 5 with the order reversed in the second. Both sides ran the default workload of 400 runs of 3 steps.

v0.2.0 had no benchmark of the engine path. Its checkout got `engine-bench.ts` as day 76 first committed it (`499641f`), which runs on the v0.2.0 code unchanged and measures the same workload as today's. Medians of the 10 runs of `pnpm run bench`:

| Measure                           |      v0.2.0 |       v0.3.0 |       Change |
| --------------------------------- | ----------: | -----------: | -----------: |
| Runs completed per second         |        82.5 |        106.7 |         +29% |
| Steps completed per second        |       247.4 |        320.0 |         +29% |
| Statements per run, all           |        77.9 |         41.3 |         -47% |
| Statements per run, without polls |        70.0 |         35.3 |         -50% |
| Start a run, p50 / p99 (ms)       | 18.4 / 95.5 | 19.6 / 103.1 | within noise |
| Run end to end p50 (ms)           |       4,206 |        3,117 |         -26% |
| Run end to end p95 (ms)           |       4,297 |        3,175 |         -26% |
| Run end to end p99 (ms)           |       4,310 |        3,187 |         -26% |

Runs per second ranged from 75.8 to 89.2 on v0.2.0 and from 100.8 to 110.6 on v0.3.0, so the ranges do not overlap. Half the statements bought 29% more runs, not twice as many: the statements that are left and the work in the process between them cost more than the ones that are gone. The end-to-end figures are the drain time of a saturated queue, as in the sections above.

The recorder path, `pnpm run bench:recorder` against the `pnpm run bench` of v0.2.0, did not change:

| Measure                     |     v0.2.0 |     v0.3.0 |       Change |
| --------------------------- | ---------: | ---------: | -----------: |
| Runs started per second     |      1,380 |      1,348 | within noise |
| Steps completed per second  |      1,166 |      1,158 | within noise |
| Events appended per second  |     72,869 |     70,213 | within noise |
| Start a run, p50 / p99 (ms) | 9.4 / 60.0 | 9.8 / 61.5 | within noise |
| Run end to end p50 (ms)     |        461 |        474 | within noise |
| Run end to end p95 (ms)     |        563 |        580 | within noise |
| Run end to end p99 (ms)     |        574 |        587 | within noise |
| Append 10 events, p50 (ms)  |        2.0 |        2.1 | within noise |
| Append 10 events, p95 (ms)  |        3.8 |        3.7 | within noise |
| Append 10 events, p99 (ms)  |        4.8 |        4.7 | within noise |

Every row's ranges overlap. Most medians of v0.3.0 are 2 to 5% worse, so a small cost of the lease fence and the lock order cannot be ruled out, as on day 67. The remote Postgres, the empty poll and the `EXPLAIN` figures were not measured again.

The chaos suite ran on the same tree with 30 repetitions per scenario: 720 repetitions across the 24 scenario runs, 0 invariant violations (`docs/CHAOS_REPORT.md`).

## What to try next

- The engine's three-step run costs 36 statements in `run-statements.integration.test.ts` and 35.3 per run under load without the polls, against 14 for the recorder path. Each decision still reads the run row in a statement of its own before its history (`E57.1`), and each workflow task is acked by a statement of its own after the transaction that recorded its decision (`E57.2`): eight statements of a three-step run.
- The engine path completes about 89 runs per second where the recorder path completes 304, a gap the statement count explains only in part. A CPU profile of the benchmark process would show how much of the rest is replay and workflow code.
- The dequeue's lane walk (day 78) measured 2 to 5 percent below day 77 in two series of the one-namespace engine benchmark, with overlapping ranges. A longer series, or a count of the index entries each poll steps over while tasks churn, would show whether the walk's extra probes over entries of completed tasks cost the busy path, and whether a lane with only invisible tasks should be skipped by the walk.
- At a round trip of 10 ms the engine path keeps a quarter of its throughput and more connections do not help. Repeating the remote benchmark with a higher engine concurrency would show whether more tasks in flight do, and running the workers on separate machines whether the single benchmark process matters.
