# Deferred entries up to day 72

This file keeps `docs/DEFERRED.md` as it stood at the close of day 72, when every deferred entry was a section of prose. Day 73 turned that file into one table. Each section below carries the entry number its rows start with in the table: the rows of `E07` are `E07.1`, `E07.2` and so on. The text is kept as it was written and is not updated; the status of each edge lives in the table. `scripts/deferred-table.mjs` counts the entries here and fails when one has no row there.

## E01 Jaeger check of the span tree (day 24)

The "Done when" item for day 24 asks for a run with a child workflow to appear in Jaeger as one unbroken span tree. The compose file now starts Jaeger (`docker compose up -d jaeger`), but the session that built the day had no Docker daemon, so the tree was verified against an in-memory exporter instead: one trace id, one root, every parent present, in `packages/core/src/observability/run-tracing.test.ts`. The OTLP exporter and the Jaeger UI were not exercised. To close this: run a traced parent and child workflow with `createTracingProvider({ otlpEndpoint })` against the compose Jaeger and confirm the tree in the UI.

## E02 Chaos faults that need control of the server (day 27)

The chaos suite injects most faults in front of Postgres (see ADR-0037). Since day 70 the `postgres-restart` scenario stops and starts a real server under load (ADR-0079); it runs with `fsync` off, so it is a crashed server process, not a power cut. Still not covered: a real fsync stall or a full disk, a power cut that loses unflushed writes, and packet loss between hosts. To close this: run the same scenarios against a server with `fsync` on whose data directory sits on a throttled or size-limited device.

## E03 Broken connections returned to the pool (day 27)

Code that takes a client with `pool.connect()` releases it with `client.release()`. When the connection died while the client was held, the client goes back into the pool and the next statement on it fails once before pg drops it. The engine survives this because a failed task is redelivered, but a statement fails that did not need to. To close this: release with `client.release(error)` in the catch paths of the recorder, the timer scheduler, the schedule manager and the projection store, or evict a client in `createPool` when it reports an error.

## E04 Benchmarks on more than one machine (day 28)

`docs/BENCHMARKS.md` is measured with the benchmark process and Postgres on one 4 core machine with default settings. Not measured: workers on separate hosts, a remote database, a tuned Postgres (`shared_buffers`, `synchronous_commit`), and runs that execute through the workflow decision loop (the benchmark drives the recorder directly, as the chaos suite does). The statements per run (about 47) are the main lever left; see the "What to try next" list in that file. To close this: run `pnpm run bench` against a Postgres in compose from a second machine and add the figures next to the local ones.

## E05 The packages are not on npm yet (day 41)

Every package builds to `dist` and the packed tarballs install into an empty directory and run `npx wf dev` (the `packages` job of `ci.yml`), so the old limit of running only from a checkout is gone. They are not published to a registry yet. The release pipeline exists since day 42 (`docs/RELEASING.md`) but needs the owner's one-time npm and GHCR steps. To close this: do those steps, push a release tag and install from the registry instead of from tarballs.

## E06 Examples against a real provider and warehouse (day 29)

The payment gateway and the warehouse of the examples are in memory, so the demos prove the workflows, the compensation, the retries and the idempotence of the steps, not an integration. Nothing deploys the examples as a separate worker process; `wf worker --module examples/payment-saga/src/index.ts` is the way to run one. To close this: add a gateway implementation over a real sandbox API and a warehouse over a second Postgres schema, and run the demos against them.

## E07 The image was not built and is not published (day 30)

The Dockerfile and the compose `engine` profile were written in a session without a Docker daemon. The build steps were reproduced outside Docker (see ADR-0040), but `docker build` has not run, and the image is not pushed anywhere. The `docker` job in CI builds it and, since day 39, runs the split services (two migrations together, an `api` container, two `worker` containers, the payment saga, a metrics check and the compose services); the day 39 session had a `docker compose config` check but no daemon either, so the first CI result of that job is the first time those steps run. The tag triggered workflow that pushes the image exists since day 42 (`docs/RELEASING.md`); its push step has not run. To close this: do the GHCR steps in that file and push a release tag.

## E08 The release object (day 30)

`CHANGELOG.md` holds the release note. The annotated tag `v0.1.0` is on `origin`, on commit `67c63c9` (`chore(repo): license under apache-2.0`, ADR-0041); the owner pushed it, because the session git proxy rejects tag pushes from agent sessions. A GitHub release object is not created yet, and the session tools cannot create one. To close this: in GitHub, draft a release from the `v0.1.0` tag and paste the `0.1.0` section of `CHANGELOG.md`.

## E09 Production entry points of the cli (day 30, mostly closed on day 39)

`wf serve` runs the API alone and `wf serve` and `wf worker` take pool size, log level and format, a tracing endpoint, quotas (serve), the compactor schedule and a health port (worker). What is still missing is an admin command for namespaces, keys and quotas: `wf serve` can register one key from `WF_API_KEY` and set the quotas of its namespace, nothing lists, rotates or revokes keys. To close this: see "Next" in `docs/ROADMAP.md`.

## E10 Real-time pacing in polling test loops (day 31)

The `setTimeout(resolve, 10)` and `setTimeout(resolve, 25)` calls that remain in `packages/worker/src/engine/engine.integration.test.ts`, `examples/etl-pipeline/src/etl-pipeline.integration.test.ts`, `examples/payment-saga/src/payment-saga.integration.test.ts` and `packages/cli/src/cli.integration.test.ts` are not waits for a clock: each one yields between two polls of a run that a real engine loop is advancing, while the test moves a shiftable fake clock. They bound how fast the test polls, not how long it waits, and the loops end on the run status. To close this: give the engine a manual tick (`runOnce`) so the tests drive the loops instead of polling, then delete the yields. The other `setTimeout` matches in tests are fakes or assertions about the sandbox and are not waits. `examples/hello` no longer waits on real time: it polls the run history for `timer_started`.

## E11 Limits of the sandbox and of the recorded context values (day 32)

- The sandbox refuses the globals by looking them up at call time. Code that saved a reference before a decision (`const now = Date.now` at module load, `import { randomUUID } from "node:crypto"`, a library that captured `setTimeout`) reaches the real function unnoticed. `ctx.now()`, `ctx.random()` and `ctx.uuid()` are the only supported sources.
- The check for workflow code that is still active after quiescence follows the async resources (timers, file and network requests) created inside the decision's call chain. It does not see a non-`ctx` promise that is already settled and will only resume later through another decision's context, nor work done by a native callback that does not propagate async context.
- Every `ctx.now()` call adds a `time_recorded` event, so code that reads the time in a loop lengthens its history. A cheaper form (one marker per decision) is possible but would tie the answer of a call to the decision it was first reached in.
- `ctx.random()` and `ctx.uuid()` depend on the order of value calls in the workflow (ADR-0042); a code change that reorders them changes later values and is not detected, because nothing about them is recorded.

## E12 Command matching limits (day 33)

Cancellation is still read from the whole history: once a `cancel_requested` event exists, a wait for a command the history does not hold rejects at the call, not at the position of the cancel event. A cancel that arrived between two commands is therefore replayed as if it came first. The property test generates steps, sleeps, signals and signal-reacting branches, not `ctx.select`, `ctx.all`, children, patches or cancellation, which the live session does not resume; the cold replay of those is covered by the existing decision tests only.

## E13 Step tasks of a lost step are healed only by a workflow task (day 34)

The recorder creates the `STEP_TASK` of a `step_scheduled` event in the same transaction as the event, so a crash no longer delays a step. If a step task row is lost by other means (an operator deleting it, a manual prune), only the next workflow task of the run recreates it, through the check on a suspended decision, and a run waiting only on that step gets such a task from the janitor after the stalled run grace. The recorder also creates no task when it is built without a `queueName`; the chaos harness and the benchmark build it that way and enqueue themselves. To close this: give the janitor a check for open steps without a task.

## E14 Read-only database paths still return clients after any error (day 34)

`withClient` and `withTransaction` destroy a client only when its rollback also fails. The read-only paths that do not open a transaction (the invariant checker, the projection read) destroy the client on any error, which is safe but discards healthy connections after an ordinary SQL error. To close this: classify the error by its code and destroy the client only for connection errors.

## E15 Parked tasks and waiting runs have no operator surface (day 35)

A task parked for a code or deployment error (`NonDeterminismError`, `VersionMismatchError`, an unknown workflow type) and a run marked `waiting_on` can be read only through `Janitor.listQuarantined` and the `workflow_runs` column. The API, the CLI and the UI do not list or release them, and no metric counts parked tasks by reason. A lost enqueue on a path that ends a wait (a signal, a child result) is no longer healed by the janitor for a marked run. To close this: an API route and CLI command for quarantined tasks, and a slow safety sweep of waiting runs.

## E16 Queue routing, database time and abort limits (day 36)

- Moving a run between queues has no API; `workflow_runs.queue_name` is updated by hand and open tasks keep the old queue. `wf` and the API serve one queue per process, so a two-pool setup needs two API processes or a queue argument on the start route.
- The "two engines on different queues" proof is at component level (timer, signal, cancel, close, janitor and schedule manager against one database), not two `startEngine` instances over a long run.
- Timers and schedules still read the host or injected clock for their due check; only the task queue and the janitor use database time. A fast host can fire a timer or a trigger early by its skew.
- Catch-up instants skipped by `latest_only` or by the window are not recorded in `schedule_triggers`, so nothing shows how many were dropped. Finding the latest instant steps through every missed minute, which is slow for a schedule that was off for years.
- A step that ignores its abort signal keeps running after its lease is lost; the engine stops waiting for it, but only the step's own code can stop its side effects.
- `ERRORED` schedules have no API, CLI or UI surface yet.

## E17 Timeouts, requeue and compacted queries (day 37)

- Timeouts are set per run at creation (API start, child options). A workflow definition cannot declare a default, and schedules cannot set them, so a scheduled run is unbounded.
- A requeued dead letter is acknowledged without running the step, so the dead letter queue is now an inspection list, not a retry path. A resume flow (run the step again and let a waiting workflow continue) would need a new event kind and a design for workflows that already moved on.
- `queryRun` on a compacted run rejects with `RunHistoryCompactedError`; answering it would need the query handler state kept in the snapshot or the history kept for replay.
- `compensation_failed` is not shown in the web UI timeline as a special row, and the live session treats the new event kinds as unsupported, which makes a run that cancels replay from the top once.
- The step `details` are the own enumerable JSON-serializable properties; values that do not serialize (functions, bigint, cycles) are dropped silently.

## E18 API, UI and CLI hardening (day 38)

- API keys still have no expiry, no `last_used_at`, no scopes and no admin endpoint, and `issue` still creates a namespace silently (`docs/process/REVIEW.md` section 4, item 8). Only the items of the day's scope were done.
- The throttle counts failures per socket address, so clients behind one proxy or NAT share a budget, and a valid key from a throttled address is refused until the window ends. Reading `x-forwarded-for` needs a trusted proxy setting that does not exist. The counters live in process memory, so the budget is per API process.
- `metricsCacheMs` defaults to 0 and `maxStreamsPerNamespace`, `maxStreamLifetimeMs` and the throttle are options of `createApiHandler`; no bundled process sets metrics caching or a metrics token yet (the entry points are day 39).
- A run stream reads each slice whole: a history of hundreds of thousands of events arrives in one `slice` event. The page limit applies to `/history` only.
- `dee_task_latency_seconds` and `dee_leases_reclaimed_total` are still not filled by a bundled process, and `/metrics` still runs its aggregates on every uncached scrape.
- `maskSensitiveFields` stays unwired; the documentation now says so. Masking in the UI and the API would change what operators can debug.
- The UI cancel and requeue confirmations use the browser `confirm` dialog, which a page cannot style and a test must answer.
- `wf worker` can still spawn `docker compose` in production, and `migrateUp` still takes no lock (review items 1 and 2; day 39).

## E19 Metrics of a worker are scraped one by one (day 39)

`dee_task_latency_seconds` and `dee_leases_reclaimed_total` live in the memory of the process that observed them, so the API process shows neither and a fleet needs every worker scraped and summed. A shared place for them (a table the workers flush into, or a push gateway) would make one scrape complete. The API's failed authentication throttle and rate limit are also per process (ADR-0048, ADR-0033).

## E20 Sticky claims cost a write per decision (day 39)

A worker refreshes its claim on a run after every decision that leaves the run open (`run_stickiness` upsert) and deletes it when the run closes. That is one statement per workflow task. The claim is not checked against the cache: a worker whose cache evicted the run still holds the claim until it expires (60 seconds by default) and the other workers wait for it. Releasing the claim on eviction, and measuring the write against the replay it saves, are open.

## E21 The v0.1.1 tag (day 40)

The session could not push the annotated tag `v0.1.1`, so it is not on `origin`. `CHANGELOG.md` holds the release note. To publish it, from a clone of the repository with the commit of `chore(release): v0.1.1` checked out on `main`:

```sh
git checkout main && git pull --ff-only
git tag -a v0.1.1 -m "v0.1.1" "$(git log --format=%H --grep='^chore(release): v0.1.1' -n 1)"
git push origin v0.1.1
```

The commit hash is also written in `STATE.md`, day 40.

## E22 Chaos limits (day 40)

The engine scenarios inject faults through checkpoints of the step handler, moved clocks, proxies and a frozen process; they do not kill a process at an arbitrary instruction. The workloads use one step, one sleep or one signal wait; since day 71 child workflows, continue-as-new, updates, external events and reset have workloads of their own (ADR-0080), compaction does not. A run that carries the waiting marker is never reported as stalled, so the checker cannot tell a signal that never arrives from one that is late. The nightly workflow is in `.github/workflows/chaos-nightly.yml`; its first scheduled run happens on `main` after the push, and a manual run can be started with `workflow_dispatch`.

## E23 The publishing steps of the release pipeline have not run for real (day 42)

The workflow `release.yml` rehearses everything except `npm publish` and the GHCR push in a dry run. The two publishing steps need the owner's npm scope, the trusted publishers and the GHCR visibility (`docs/RELEASING.md`); until then they are unproven, as are the exact options of `npm publish --provenance` under trusted publishing and the arm64 build under QEMU. To close this: do the one-time steps and push a pre-release tag, then a release tag.

## E24 Catching up a long-paused schedule walks every missed minute (day 42)

A schedule with `* * * * *` whose `next_fire_at` lies months in the past is caught up by stepping through the cron times one by one, so the first tick after a long pause costs time proportional to the pause (about 22 seconds for 270 days on a laptop). It surfaced as a test that pinned its start date and slowly crossed the 30 second test timeout; the test now starts one hour ago. To close this: jump straight to the last due time for the `latest_only` policy instead of iterating.

## E25 Embedded mode leaves a few surfaces out (day 43)

`startWorkflow`, `signalWorkflow` and `cancelWorkflow` take a `pg` `PoolClient`; a `pg.Client` or a connection of another driver (Drizzle, Knex, Prisma) needs a small adapter that is not written. The CLI has no `--schema` flag or `WF_SCHEMA` variable: `wf worker`, `wf serve` and `wf migrate` follow the `search_path` of `DATABASE_URL`. The SQL function `start_workflow` cannot set run or execution timeouts and always writes plain JSON, so it cannot be used with a compressing codec. There is no SQL counterpart for signal and cancel. To close this: an adapter type over `query`, a `--schema` flag on the three commands, and timeout parameters on the function.

## E26 Types the entry points use but do not export (day 44)

The API reports in `api-reports/` carry `ae-forgotten-export` warnings: public signatures of `@dee/core` refer to `RunTimeoutLimits`, `TaskLease`, `StepTaskContext`, `stepTaskPayloadSchema` and five command types, and `@dee/cli`'s `CliHooks` to `ProcessHooks`, `HistoryHooks` and `DatabaseHooks`, none of which are exported. A user can use the values but cannot name their types. To close this: export them (or narrow the signatures), run `pnpm run api:update` and commit the reports.

## E27 OpenAPI responses are not compared with a committed document (day 44)

`docs/STABILITY.md` promises the `/v1` request and response shapes. The OpenAPI document is generated from the route schemas and checked to be valid, but nothing compares it with a committed copy, so a changed response field passes CI. To close this: commit the generated `/openapi.json` next to the API reports and fail CI when it changes without an update, the way `pnpm run api:check` does for exports.

## E28 A history export reads every page through the API (day 44)

`wf history export` uses the API, so it needs a running `wf serve` and a key, and a compacted run cannot be exported at all. To close this: add a `--database-url` mode that reads `run_events` directly, and decide whether an export of a compacted run should carry its snapshot.

## E29 Updates leave a few edges open (day 45)

The validator runs once, on the API side, against the state the run is in; it is not run again inside the workflow, so a handler cannot assume anything the validator did not check at that point. An update whose handler still waits (for a step, say) when the run completes, fails or continues as new never records `update_completed`, and its caller gets `accepted`; continue-as-new does not carry it over. The wait for the outcome polls the history every 50 ms instead of using `LISTEN`/`NOTIFY`. The live session of the sticky decider does not resume update handlers, so such a workflow is replayed in full on every decision. To close these: decide whether a handler still running at close should fail its update with a typed error, move the wait onto a notification channel, and teach the live session to deliver `update_accepted`.

## E30 Events, triggers and conditions leave a few edges open (day 46)

Buffered events in `external_events` are never deleted; they only stop matching once `expires_at` passes, and `event_waits` rows stay after their run closes. Event triggers can be created and listed but not removed or paused, and there is no CLI command for events, triggers or signal-with-start. `signalWithStart` has no embedded (`PoolClient`) form in `@dee/core`'s transactional API, and it answers `RunNotOpenError` for a key whose chain closed instead of starting a new run. `ctx.condition` cannot be a branch of `ctx.select`, and the live session of the sticky decider falls back to a full replay for `waitForEvent` and `condition`. Events of the same name and key are not ordered by a sender sequence, only by `received_at`. To close these: a janitor sweep for expired events and closed waits, `DELETE /v1/event-triggers/{id}` (the router only knows GET and POST today), `wf event send` and `wf run signal-with-start`, an embedded `signalWithStart`, and live-session support.

## E31 Search attributes and visibility leave a few edges open (day 47)

An ordering on a search attribute (`amount > 10`) is evaluated row by row while the namespace or status index is walked, so a selective range with no other filter reads many runs (51,000 for one match in 1,000 over 100,000 runs, 33 ms) and a range that matches nothing reads all of them. A time held in a string attribute compares as text, which is only right for UTC ISO-8601 values. The memo is set at start and carried by continue-as-new, but a workflow cannot change it. `wf run start` takes no `--search-attributes` or `--memo`, the SQL function `start_workflow` takes neither, and a run started before migration 0024 has none. The grammar has no `in`, `is null`, `like` or ordering clause, and the live session of the sticky decider falls back to a full replay for a workflow that upserts. To close these: declared attribute types per namespace with an expression index per numeric or time attribute, `ctx.upsertMemo`, the cli flags and a `start_workflow` overload, `in (...)` and `exists(name)`, and live-session support.

## E32 Heartbeats, step timeouts and typed definitions leave a few edges open (day 48)

A heartbeat does not renew the task's lease, so a step that heartbeats past its visibility timeout is still redelivered to another worker; heartbeats are coalesced but not throttled by time, so a tight loop of heartbeats writes as fast as the database answers; and a heartbeat write that fails is dropped without a log line. The heartbeat timeout is enforced by the worker running the attempt, so a dead worker is still noticed only by lease expiry. A task enqueued before day 48 has no `scheduledAt` and no schedule-to-close deadline. The history and the UI do not show heartbeats. Typed definitions cover the workflow side only: `signalRun`, `queryRun`, `updateRun`, the embedded `signalWorkflow` and `startWorkflow` and the HTTP client still take names and `unknown` payloads, and `ctx.waitForEvent` has no event definition. To close these: renew the lease from a heartbeat, throttle heartbeat writes by an interval, log dropped writes, show the last heartbeat on the run page, and add typed overloads to the client functions and a `defineEvent`.

## E33 Priorities and fairness leave a few edges open (day 49)

A run's priority is fixed at start: there is no way to raise it while it runs, a child run always inherits its parent's (`ctx.startChild` has no `priority` option), `wf run start` has no `--priority` flag, and the `start_workflow` SQL function takes none. The run list and the run page do not show the priority. Priority is strict, so a steady stream of urgent work starves the rest; there is no aging. Fairness is per namespace within a queue and does not weigh namespaces, and an empty poll probes every namespace, so a database with thousands of namespaces pays for each. To close these: a `PATCH /v1/runs/{id}` priority change that also updates the open tasks, a child option, the cli flag and a `start_workflow` overload, priority in the run description, weighted turns per namespace, and a lane list limited to namespaces that have open tasks.

## E34 Concurrency keys leave a few edges open (day 50)

A key is evaluated by the worker, so a keyed run's first task is leased once without a slot only to record the key, and a run started before its workflow had a rule gets its key at its next task. A key function that throws fails the task like any handler error. The run slot follows open tasks, not leases: a run whose step waits out a retry backoff keeps its slot, and a run whose step task waits for a step slot can hold a run slot meanwhile. A dead-lettered step acks its task before the follow-up workflow task is written, so for that moment another run of the key can take the slot. Within a pool every waiter is held to its own limit, so two definitions sharing a key text with different limits get different answers. A dequeue scans past blocked keyed tasks on every poll, and a batch that holds several tasks of a full key leases fewer than `limit`. `concurrency_slot_history` is never pruned. `readRunConcurrency` judges due tasks by the database's time. The UI hint is read with the run description, so it does not change until the run page refreshes, and the run list does not show it. To close these: evaluate keys where the run starts when the starter has the definition, enqueue the dead-letter follow-up in the dead letter's transaction, a per-key wait index, history retention with the run, and the hint in the run list.

## E35 Rate limits and start policies leave a few edges open (day 51)

A step task refused by a rate limit is leased once to learn that, and a step with both a key limit and the queue limit spends the key's admission even when the queue limit then refuses it, so the pair admits less than either limit allows. A rate limited task holds its run's concurrency slot while it waits. The limiter trusts the callers' clocks: processes whose clocks disagree see slightly different windows. Debounce and singleton are API options only: the embedded `startWorkflow`, the `start_workflow` SQL function, child workflows, schedules, event triggers, `wf run start` and the UI do not take them, and continue-as-new does not carry the singleton key, so the next run of a chain is not counted as the key's open run. A pending start fires only while an engine's schedule loop runs, at most one interval late, and there is no endpoint to list or cancel pending starts. An expired idempotency key is freed by the next start with that key, not by a sweep. To close these: check rate limits in the dequeue statement, evaluate the queue limit first, a per-run start policy for the other start paths, the singleton key on `run_continued_as_new`, and `GET`/`DELETE /v1/pending-starts`.

## E36 Pauses and schedule policies leave a few edges open (day 52)

A pause stops the dequeue only: a task a worker leased before the pause runs to its end, and a paused run keeps a concurrency slot while it has an open task. A queue pause holds one namespace's queue; there is no pause of a queue across every namespace for an operator, and the API pauses queues only for the caller's namespace. Pauses are not events, so a run's history does not show when it was held, and there is no metric of paused tasks. The UI's pause buttons cover the run, the API's queue and the namespace, not a named queue. Schedules created through the API go to the API's queue and need an engine of that queue to fire; a schedule cannot be edited or deleted, the UI cannot create one, and the run list does not show which schedule started a run. `cancel_other` requests cancellation and waits: a workflow that ignores its cancellation keeps the buffered trigger waiting. A backfill handles its triggers one transaction each, so a backfill that fails halfway leaves the first triggers handled (a repeat finishes it), and it is capped at 1000 triggers per request. The dequeue statement's estimated cost on a fresh database is about 96,000, just under Postgres' default `jit_above_cost` of 100,000; the next predicate added to it can push every poll into JIT compilation (about 100 ms each), so the pause filters are only added when something is paused and a test watches the cost. To close these: a session or role setting of `jit = off` for the engine's pool, or a smaller dequeue plan, an operator-level queue pause, a `run_paused` marker in the history or a metric, schedule update and delete routes, a create form in the UI, and a cancel timeout after which `cancel_other` terminates.

## E37 Fewer statements per run leaves a few edges open (day 53)

The 15-statement budget holds for the benchmark's three-step run, the path day 28 measured. A three-step run on the engine costs 86 statements counted the same way (down from 150), because the engine does more per task: before a step it reads whether the step already has a result, the next attempt number, the last heartbeat and the run's `traceparent` (four reads), after a decision it writes the run's waiting marker and its sticky claim and reads the dead letters of a suspended run, it heals missing step tasks in a transaction of its own, and the worker acks a step task the step processor already acked. A decision with children, timers, event waits, search attributes or continue-as-new still runs its side effects from TypeScript inside its transaction. A merged workflow task keeps the payload of the first, so its `reason` names only the first cause. Every workflow task insert locks its run's row, which serializes inserts per run and can deadlock with a transaction that locks two runs in the opposite order (Postgres aborts one). The lease batcher groups by event loop turn, so tasks that finish a few milliseconds apart still ack one by one. To close these: one `prepare_step` function for the reads before a step, folding the waiting marker and the sticky claim into `record_workflow_task`, skipping the step task heal when the recorder already enqueued every step, a worker ack that knows the handler acked, the side effects of the remaining event types in SQL, and a short flush window for the lease batcher.

## E38 Wake-ups and leader election leave a few edges open (day 54)

`wf serve` and `wf worker` have no flag for wake-ups yet: they create their pools without `notifyWakeups` and start the engine without `wakeups`, so only an embedding service gets them, or a database with `dee.notify_wakeups` set by `alter database` plus an engine started from code. Only an insert into `tasks` notifies; a task that becomes visible through a nack with a delay, a reclaim, a requeued dead letter, a released concurrency or rate limited task, or a pending task whose `visible_at` lies in the future waits for a poll. All listeners of a database share one channel and filter by schema and queue in the process, so a database with many schemas wakes every listener for every enqueue. The leader's liveness check is `select 1` on its session, which proves the session, not that the lock is still held, and a leader that is alive but stalled keeps the lock; there is no metric or log line for leadership changes, and the ops server's `/ready` does not say which engine leads. A batch of timers aborts as a whole when one of its runs gets a concurrent append. To close these: `--wakeups` on the worker and serve commands, a notification from the update paths that make a task visible, one channel per schema, a lock check through `pg_locks`, a `dee_leader` gauge, and per-run savepoints in the timer batch.

## E39 Retention leaves a few edges open (day 55)

A namespace's retention can only be set from code (`setNamespaceRetention`); there is no API route, `wf` command or UI for it, and the run page does not say that a run was purged. The sweep reports what it deleted to its caller but exports no metric and writes no log line. `step_results`, `run_snapshots`, `run_stickiness`, `step_heartbeats` and the run rows themselves are not purged, so they still grow with the number of runs, and `run_events` shrinks only through the compactor until day 56 partitions it. A backfill over a purged range starts runs again, because the `STARTED` triggers that made it idempotent are gone. Finished tasks move only while an elected engine runs its loops: an embedding that starts no engine, or `retention: false`, keeps them in `tasks`. Open runs are never compacted (ADR-0065). The dequeue now assumes about ten namespaces when it plans (`dequeue_lane_namespaces`), which keeps a busy queue's polls clear of JIT, but a database with hundreds of namespaces and bloated task indexes can still cross `jit_above_cost`; `jit = off` for the engine's sessions is still not set. To close these: `PUT /v1/namespaces/{name}/retention` with a `wf namespace retention` command, a `dee_retention_rows_deleted_total` counter, purging step results and snapshots with a run row tombstone, a backfill that refuses ranges older than the retention, a retention sweep in `wf serve`, and `jit = off` on the engine's pool.

## E40 Partitioning, archival and read replicas leave a few edges open (day 56)

Partitions are always one UTC day of run creation and the engine creates seven ahead; neither the width nor the archive layout can be changed, and there is no API, `wf` command or UI to list partitions, see which were archived, or drop one by hand (`createPartitionMaintainer().listPartitions()` and the `run_event_partitions` table are the only views). The archive goes to a local directory only; an object store would be a `RunEventArchive` of its own. `wf history import` writes exports for replay and does not load an archive back into the database. A partition is dropped only when every run created that day is purged, so one run that is never purged keeps its day forever, and the legacy partition from before migration 0037 stays until all of its runs are purged. Read-your-writes on a replica holds within one API process for ten seconds; a client that reaches another process behind a load balancer reads at the replica's lag, and the UI and CLI do not pass a consistency token. The replica is not checked by `/ready`, and its lag is not exported as a metric. `wf worker` reads `/metrics` gauges from the primary. Ad hoc reads of `run_events` outside the hot path (the janitor's stalled-run scan, the invariant checker, the compactor's delete) plan over every partition. To close these: a `wf partitions` command and an admin route (day 57's admin surface), an S3-style archive, an import that restores a run into the database, a consistency token carried by the API clients, and a replica lag gauge.

## E41 The admin surface leaves a few edges open (day 57)

An `admin` key acts on every namespace; there is no admin scoped to one namespace, and no scope between `operate` and `admin` (for example one that may set quotas but not issue keys). The audit entry is written after the action in its own statement, so a crash or a failed insert between the two loses the entry (logged at `error`); the log has no retention, is not exported as metrics, and only `wf audit list` and `GET /v1/admin/audit-log` read it. Starts, signals, updates and events are not audited. The UI has a quarantine page but no pages for namespaces, keys, quotas or the audit log, and it does not hide the buttons a `read` key may not use. A key cannot be rotated in place or have its scope or expiry changed; issue a new one and revoke the old one. A namespace cannot be renamed or deleted. Day 55's namespace retention and day 56's partitions still have no admin route. To close these: namespace-scoped admin keys, the audit insert inside the action's transaction, an audit retention setting, admin pages in the UI that read the key's scope from `GET /v1/namespace`, `wf keys rotate`, and admin routes for retention and partitions.

## E42 Payload encryption leaves a few edges open (day 58)

The SQL function `start_workflow` and the embedded `startWorkflow`, `signalWorkflow` on a caller's client store the payload they are given; a caller that wants it encrypted must encode it with the codec first, and there is no option on those functions for it. `wf replay` and `replayHistories` do not decode an exported history, so an encrypted history replays with ciphertext as input and fails. `wf dev` does not read `WF_ENCRYPTION_KEYS`. Error messages and details (`RecordedError`), the memo and search attributes stay in clear text. There is no re-encryption of old payloads under a new key, so a key can be dropped only once every payload it wrote is purged, and nothing reports which key ids are still in use. The codec endpoint runs in the API process; a separate codec server that keeps the keys away from the API needs client-side encoding in every client. To close these: a `payloadCodec` option on the embedded functions and on `replayHistories`, the variables in `wf dev`, a key usage report over the stored envelopes, and a re-encryption job.

## E43 Reset, fork and batches leave a few edges open (day 59)

A cut cannot leave a timer, a child workflow, an event wait without a timeout or an update unfinished; the new run would need its own timer row, child link or wait registration, which the reset does not create. A reset of a child run makes a top-level run, and the parent is not told. The run page and `describeRun` do not show the reset link (only the `workflow_runs` columns hold it), and a run that was reset is not marked in the run list. A batch reset cuts every run at the same step number or before its failed step; there is no per-run event cut. A requeue batch requeues dead letters whose run already failed (day 37 made a dead letter final for its workflow), so it changes nothing for those runs but the entries. A batch cannot be paused or cancelled by its own route: cancelling or terminating its workflow run stops it, and the targets it did not reach stay `PENDING`. Batches have no retention, and their targets are not covered by the retention sweep. The UI's reset form cuts at an event only, and the batches page cannot show a batch's targets. To close these: timers and child links created by the reset, a `resetFrom` field in `describeRun` and the run page, `POST /v1/batches/{batchId}/cancel`, batch rows in the retention sweep, and a targets table in the UI.

## E44 Two lock order inversions remain (day 62)

ADR-0072 maps every path that takes more than one of the event address, ancestor run, run, task, timer and slot locks. Two paths still invert the order. `sendEventOnClient` (`packages/core/src/events/external-events.ts`) locks every run waiting on an address in id order, so when a child and its parent wait on the same address and the child's id is lower, it holds the child and waits for the parent while a decision of the child holds the parent and waits for the child. `TaskQueue.dequeue` locks a workflow task and then inserts a run slot whose foreign key takes `for key share` on the run, the reverse of a path that holds the run and then locks the same pending task; this needs a run with a concurrency key and no slot yet, and no test shows it yet. To close these: lock each waiting run with its parent first in `sendEventOnClient` (or deliver to a run that is held on a later pass), lock the run before the slot insert in `dequeue` for runs with a key, and a test for each that holds the opposite lock.

## E45 The merge trigger scans a fresh tasks table once per row (day 63)

`tasks_merge_pending_workflow_task` (migration 0031) looks up the pending workflow task of the new row's run. Postgres caches the plan of that lookup per session, and a plan made while `tasks` is empty or never analyzed is a sequential scan. One statement that inserts many workflow tasks into such a table then scans the table once per row: 10,000 rows took 13 to 15 s locally on day 63 (13.8 s of it in the trigger, measured with `track_functions`), against 2.8 s with `plan_cache_mode = force_custom_plan`. `flow-control.integration.test.ts` now seeds with that setting, and so does `packages/core/src/queue/task-priority.test.ts` since day 67: its first 10,000-task seed took 11 s locally and grew on CI from 13 s (day 63) to 27 s as week 1 added parallel integration files, until it timed out at 30 s in CI run 47789901314 on `90a5593`; with the setting it takes about 2 s locally. The engine is affected only until autovacuum analyzes `tasks`, which invalidates the plan, but a batch start into a new database in one statement would pay it. To close this: set `plan_cache_mode = force_custom_plan` on the trigger function, or analyze `tasks` at the end of the migrations, measured against the statement count and latency of the decision path.

## E46 The v0.2.0 tag and its release run (day 60)

Closed on 2026-12-01 except for npm. The owner pushed `v0.1.1` on `b26e5d9` (no release run: `release.yml` did not exist at that commit), `v0.2.0-rc.1` on `b9f7057` (dry run green in every job, draft deleted) and `v0.2.0` on `b9f7057`. In the `v0.2.0` run `verify` and `image` passed, so `ghcr.io/utkutvskin/durable-execution-engine` carries `0.2.0`, `0.2`, `0` and `latest`. The `npm` job failed with `E404` on `@dee/core` and published nothing: the `@dee` scope on npm belongs to another account. `github-release` was skipped, and the owner created the `v0.2.0` release by hand.

Still open:

- Rename the packages to a scope the owner controls, then release `0.2.1` through the pipeline (`docs/RELEASING.md`, npm scope).
- Publish each renamed package once by hand and add `release.yml` as its trusted publisher.
- Make the GHCR package public and link it to the repository.

## E47 A bound on the wait for a timed-out step attempt (day 65)

Since day 65 the step processor waits for a timed-out attempt to settle before it schedules the retry, and the worker keeps renewing the lease meanwhile (ADR-0075). A step that ignores its abort signal and never settles therefore holds its task, its lease and its worker slot until the worker stops; the run does not move on. Not done: a bound on that wait after which the worker stops renewing the lease, so the retry starts once the lease expires and the hung attempt is reported as a zombie. To close this: give the step processor a way to hand the lease back to the worker (for example an `abandon()` on the task context that stops the heartbeat without settling the task), call it a configurable time after the deadline, and test it with a step that never settles.

## E48 Fixed sleeps that stay in tests (day 68)

`test/tooling/fixed-sleeps.test.ts` fails on a fixed sleep in a test file: a `setTimeout` that resolves a `new Promise`, or a call imported from `node:timers/promises`, outside a polling loop. A polling loop is one that can end on a condition (its body breaks, returns or throws, or its condition is more than a counter against a bound); its sleep only paces the poll. Every fixed sleep that stays is listed below with its count, and the test also fails when a file has fewer than listed. No sleep before a negative assertion remains: the ones in `retention.integration.test.ts`, `rate-limits.integration.test.ts`, `engine.integration.test.ts` and `migrator-lock.test.ts` were replaced on day 68 by an engine tick or an awaited state.

- `packages/api/src/hardening.test.ts` (1): the stub metrics render takes 20 ms so that ten concurrent scrapes overlap one render. It precedes a positive assertion (one render), so a slow machine makes the test fail, not pass without proof. To close this: a render gated on a promise the test releases once the server has accepted all ten requests, which needs a hook in the API server that counts waiting scrapes.

The polling loops of day 31 (above) remain: they wait on a condition with a real-time pace. To close them: drive those tests with `manual: true`, `Engine.poll` and `Engine.tick` and delete the polls.

## E49 Large tests without a measured budget (day 69)

Only `batch.integration.test.ts` "terminates 1,000 runs exactly once each" and `crash-recovery.integration.test.ts` "brings 20 runs to a terminal state after 20 workers are killed" state a budget from a measured time (ADR-0078). The other large tests keep a fixed timeout that held in one local run of `scripts/verify-under-load.mjs` (three copies of `pnpm run verify` on two CPUs, 18 minutes): the 10,000-row seeds of `task-priority.test.ts`, `flow-control.integration.test.ts`, `batched-timers.test.ts` and `retention-sweeper.test.ts`, the 100,000 runs of `partition-migration.integration.test.ts`, and the chaos suite. The polling helpers count attempts, not time, so their real budget grows with the machine's slowness. The load job's report names failed tests but not how close a passing test came to its timeout. To close these: a budget constant per large test, measured the same way, and per-test durations in the load job's report. The chaos scenario `network-latency` on the engine runtime (80 ms visibility timeout, 25 ms heartbeat, 2 to 9 ms of packet delay) failed `workload-converged` once in each of two of three local runs of three parallel copies of the engine and chaos suites on four CPUs: repetition 0, seed 106000, still had a `RUNNING` run at the 60 s settle deadline while its other nine repetitions took about 16 s together. It did not fail alone, nor alone beside eight busy loops. It is a liveness finding, not a broken safety invariant; whether leases are lost faster than an attempt can finish under that load, or a run is left without a task, is not yet known. To close it: keep the schema of a repetition that does not converge and report its open tasks and leases, then reproduce under the deadlock gate.

## E50 The SIGKILL scenario covers the engine runtime only (day 70)

The `sigkill` scenario runs its engine processes on the engine runtime only. The recorder runtime's processes are still killed only at the three checkpoints of the sample flow (`worker-kill`). The restart scenario needs the Postgres server binaries (`initdb`, `postgres`) on the machine that runs the suite, found through `DEE_PG_BINDIR`, `pg_config` or `/usr/lib/postgresql/<version>/bin`; a machine that has Postgres only in Docker fails the scenario with a message naming `DEE_PG_BINDIR`. `docs/CHAOS_REPORT.md` was not regenerated on day 70: the full suite at 30 repetitions runs only in the nightly job, whose job summary carries the report with both new scenarios. To close these: a SIGKILL variant of the recorder flow, a fallback that starts the scratch server in Docker, and a report regenerated from a nightly run.

## E51 Chaos over the model leaves some features out (day 71)

The five model workloads (`child-workflows`, `continue-as-new`, `updates`, `external-events`, `reset`) inject only the TCP fault proxy's faults, at the start of step attempts and before operator calls; they do not kill processes or restart Postgres (the `sigkill` and `postgres-restart` scenarios do that for single-step runs only). Resets reach Postgres directly, so a reset whose answer is lost is not exercised. The features of days 41 to 59 without a chaos workload of their own: compaction and snapshots, batch operations, schedules and their policies, concurrency keys, rate limits, debounce and singleton, pause, retention and partition maintenance, payload encryption, and transactional enqueue in embedded mode. The rules that need a run's full history skip a run with a snapshot, so a compacted run is not checked by them. To close these: a workload per feature over the same fault fleet, and the model workloads under `sigkill`.

## E52 Time decisions still taken on a host clock (day 72)

Day 72 moved timers, the timer loop's due check and the worker's extend fallback onto the database's time, and the queue and the janitor were already there (day 36). The day's search for other places where a host clock decides against a database row found these, left as they are because they are outside timers and leases:

- A step task is visible from the deciding host's time, and its payload's `scheduledAt`, which the schedule-to-close timeout counts from, is that time too (`enqueueStepTaskOnClient`, called by the recorder and by `createEngineTaskHandler`). A host whose clock runs fast makes its step tasks wait that much before any worker can take them.
- A run's run timeout and execution deadline are computed from the API process's clock when the run starts (`run-timeouts.ts`).
- A sticky claim's expiry is the deciding host's time plus `stickyTimeoutMs` (the recorder's `record_workflow_task` call).
- `dee_queue_depth` and `dee_timer_lag_seconds` compare rows with the scraping process's clock.

To close this: pass `null` where these take a time, so the SQL falls back to `now()` as the queue does, and add a skewed host clock test for each, like `packages/worker/src/engine/database-time.integration.test.ts`.
