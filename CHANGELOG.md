# Changelog

All notable changes are listed here. The format follows Keep a Changelog and the project follows semantic versioning.

## [0.3.0] - 2027-01-01

A release about trust: runs no longer stall or repeat work in the races the review of 0.2 found, a run takes about half the database statements, and the public API is small enough to keep stable. It adds 12 migrations, `0040_cancel_timers_at_close` to `0051_workflow_task_lookup_plans`, and 0.2 and 0.3 processes cannot run side by side: follow `docs/UPGRADING.md`, which a test proves on a database left by v0.2.0 with open runs.

### Breaking

- `@dee/core`, `@dee/worker` and `@dee/api` export only what `docs/STABILITY.md` covers. The parts the engine is built from, such as the event store, the task queue, `createWorker`, `createRunService` and `createApiHandler`, moved to `/internal` entry points, which can change in any release. Change the import path, for example to `@dee/worker/internal`.
- `@dee/cli` is no longer a library. Besides its name it exports only the type `WorkflowModule`.
- `createApiServer` no longer takes `service`, `quotaGuard`, `auditLog` and `admin`, and no longer returns `routes` and `auditLog`. Use the returned `server` or `listener`.
- The payment saga and ETL example packages export their step definitions instead of `STEP_TYPES`.
- Migration `0050` replaces the SQL function `start_workflow`. Calls with the old arguments keep working, but privileges granted on the old function have to be granted again.

### Safer

- A signal, update or cancellation that arrives while another event is being recorded is decided at once. Before, it could wait until the next unrelated event, for hours if a step was backing off.
- Every path locks a run before its tasks and timers, which fixes the deadlocks found between the timer loop, the janitor, retention and step results. A nightly job looks for new ones and fails when it finds any.
- A step result is recorded only by the worker that holds the step's lease. A step still running at shutdown is not handed to another worker while its lease lasts, and the retry of a timed-out step waits until the timed-out attempt has settled. An attempt that outlives its lease is logged as a `zombie attempt`.
- What a run waits for, and which worker has it cached, is recorded with the decision, so a crash cannot leave either out of date.
- Workers send heartbeats. The runs of a dead worker move to another one within seconds instead of after 60.
- Timers and leases follow the clock of the database, so a worker with a wrong clock no longer fires a timer early or late. A leader that lost its lock steps down within one lease period.
- Closing a run cancels its pending timers in the same transaction.
- An update that completes and closes its run always returns its result. Before, a call that looked at the run at that moment answered `accepted` without it.
- A task is quarantined for failing only after `maxHandlerAttempts` deliveries that failed. Before, deliveries whose lease ran out counted too, so a task could be parked as "handler failed 8 times" after three failures and five lost leases.
- A redelivered workflow task no longer creates a task for a step its history does not know. A cached workflow is dropped when the history recorded its commands differently, so the cache cannot hide a `NonDeterminismError`.
- The chaos suite now kills processes with `SIGKILL`, restarts Postgres under load and covers child runs, continue-as-new, updates, events and resets. Its published report has 0 violations in 720 repetitions.

### Faster

- A three-step run takes about 35 statements besides the polls. The engine test that counts them, with one loop tick and the shutdown included, went from 88 on v0.2.0 to 57.
- On the benchmark machine the engine completes about 107 three-step runs per second, against 83 on v0.2.0. `docs/BENCHMARKS.md` has the figures and shows what a remote Postgres costs.
- An empty poll reads the same few pages whether there are 10 or 1,000 namespaces, and the dequeue leaves out features that `dequeueFeatures` turns off.
- Migration `0051` plans the lookup of a run's pending workflow task on every call. With a plan from an empty table, 10,000 timers due at once took several times as long.

### Added

- `@dee/client`: typed run handles that start, await, signal, query, update and cancel runs over the HTTP API (`docs/CLIENT.md`).
- Steps and updates can be declared without their handler (`defineStep(name)`, `defineUpdate(name)`, with the types `StepReference` and `UpdateReference`), so a workflow can name a step whose handler needs a database pool or a gateway. `defineStep(reference, options)` adds the handler.
- `startWorkflow` and the SQL function `start_workflow` take the start options of the API: priority, key expiry, debounced and singleton starts. All three start a run through one database function.
- `GET /v1/runs/{runId}` returns `continuedAsRunId` for a run that continued as new.
- The metric `dee_leader`, and the engine options `workerHeartbeatMs`, `waitingRunSweepEvery` and `dequeueFeatures`.
- Two examples: an agent loop with human approval, and an Express app that starts a run in the transaction of a request.

### Changed

- Priorities, concurrency keys, rate limits, debounced and singleton starts, pauses, range queries on search attributes, reset and fork, batches, payload encryption and the audit log are marked experimental: they work as before, but may change in any release.
- `wf example` runs on a queue of its own, so it works next to a running `wf dev`.

### Known limitations

- The npm packages are not published. They need a package scope the owner controls (`docs/RELEASING.md`).
- `docs/DEFERRED.md` lists the open edges.

## [0.2.0] - 2026-11-28

A release that a team can adopt: published packages and an image, a richer authoring API, flow control, a schema that scales past one table per kind of row, and the operations surface around it. It adds 19 migrations and old and new processes cannot run side by side: follow `docs/UPGRADING.md`, which a test proves on a database left by v0.1.1 with open runs.

### Added

- Distribution: every package is built to JavaScript and packed, a tag runs a release pipeline that publishes `@dee/*` to npm with provenance and pushes a multi-architecture image with an SBOM to GHCR, and the release note is cut from this file.
- Embedded mode: `startWorkflow`, `signalWorkflow` and `cancelWorkflow` write on the caller's own transaction, the `start_workflow` SQL function starts a run from a trigger, and the engine tables can live in their own schema.
- A stability policy, history events with a format version, `wf history export` and `wf replay`, which replays exported histories against new code without a database.
- Workflow updates with a validator and a result, and queries over HTTP.
- Events addressed by a correlation key, buffered until a run waits for them, triggers that start a run on an event, conditions, signal deduplication ids and signal-with-start.
- Search attributes, a memo and visibility queries over runs, in the API, the CLI and the UI.
- Step heartbeats with details, start-to-close, schedule-to-close and heartbeat timeouts, and typed definitions for steps, children, signals and queries.
- Run priorities, separate pools for decisions and steps, and fair turns between namespaces.
- Concurrency keys that limit the open runs or running steps per business key.
- Rate limits shared by every process through Postgres, debounced and singleton starts, and idempotency keys with a TTL.
- Pause and resume of a run, a queue or a namespace, schedule overlap policies including cancel-other, and repeatable backfills.
- Retention of closed runs per namespace, finished tasks moved to `task_history`, and `run_events` partitioned by day, archived to NDJSON and dropped once its runs are purged. `wf history import` turns an archive back into replayable exports.
- Reads from a read replica, with read-your-writes for the process that wrote.
- An admin API and the `wf namespace`, `wf keys`, `wf quota` and `wf audit` commands. Keys have a scope (`read`, `operate`, `admin`), an expiry and a last use, and admin and operator actions are written to an audit log.
- `wf run terminate`, `wf dlq list|requeue` and quarantined tasks in the API, the CLI and the UI.
- A payload codec for every user payload, AES-256-GCM encryption with key ids and rotation, a gzip codec that works with the Postgres store, a codec endpoint that the UI and CLI decode through, and masking in logs and the UI.
- Reset of a run to a chosen event, fork onto new code from step N, and batch cancel, terminate, signal, reset and requeue driven by a visibility query, run as a durable workflow.

### Changed

- The hot paths are SQL functions and a run has one pending workflow task, so a three-step run takes fewer statements. On the benchmark machine v0.2.0 completes 37 percent more steps per second than v0.1.1 and a run's p95 end-to-end latency is 39 percent lower (`docs/BENCHMARKS.md`).
- The background loops run on one elected process at a time, timers fire in batches, and workers can be woken by notifications instead of polling.
- `startEngine` runs a decision pool and a step pool, so with the defaults it runs up to four decisions and four steps at once.
- Every existing api key becomes an `admin` key. Issuing a key no longer creates its namespace.

### Known limitations

- The publishing steps of the release pipeline need the owner's one-time npm and GHCR steps (`docs/RELEASING.md`), and the tags of the releases are pushed by the owner.
- `docs/DEFERRED.md` lists the edges each feature leaves open.

## [0.1.1] - 2026-11-08

A patch release with the fixes from the review of 0.1.0. No migration is skipped: run `wf migrate up` before starting the new processes.

### Fixed

- Replay is deterministic: `now`, `random` and `uuid` come from the history, events replay in order, and every command is matched. Cancelled runs no longer count commands they skip.
- A step records one terminal result. A slow attempt that ends after a retry changes nothing, and the step task is created in the transaction of its decision.
- Poison tasks back off and are quarantined instead of looping, and idle runs waiting on a signal are no longer recovered by the janitor.
- Tasks, timers, signals and recovery follow the queue of their run. Lease and visibility time come from the database clock. A step that loses its lease is aborted.
- A step that uses all its attempts fails for its workflow, which can catch it and compensate. Runs and child runs can have timeouts.
- The API bounds event streams, throttles failed authentication, pages history and dead letters, and logs failures. The UI timeline no longer shows duplicates. The CLI encodes run ids and honours `Retry-After`.
- Migrations take a Postgres advisory lock, so replicas can start together.
- A failed attempt is no longer recorded after the step has its result or the run has closed, which left an invalid history.
- A lost connection while recording a step result or acknowledging its task no longer counts as a failed attempt of the step.

### Added

- `wf serve` and `wf worker` as separate production processes, with the compose services `migrate`, `api` and `worker`.
- Sticky routing by default, so a worker keeps deciding the runs it has cached.
- Task latency and reclaimed lease metrics from the engine.
- A chaos suite that drives the engine runtime: eleven scenarios, ten seeded repetitions each, run nightly with thirty.

### Known limitations

- Nothing is published yet. The container image is built by CI but not pushed.
- A sticky claim lasts 60 seconds, so a dead worker holds its runs that long.

## [0.1.0] - 2026-10-21

First release: a durable workflow engine for TypeScript that needs nothing but Postgres.

### Added

- Workflows and steps written in TypeScript. A workflow is replayed from its history after a crash, and the engine stops a run whose code no longer matches what was recorded.
- Step retries with backoff, and a dead letter queue for steps that run out of attempts.
- Crash recovery: when a worker dies, another one picks up its tasks.
- Durable sleeps and cron schedules.
- Signals, queries, cancellation with compensation, and child workflows.
- Continue-as-new for long-running workflows, and `ctx.patched` for changing code under running ones.
- An HTTP API with API keys, namespaces and quotas.
- A web UI for browsing runs, sending signals and requeueing failed steps.
- Prometheus metrics, JSON logs and OpenTelemetry tracing.
- The `wf` CLI. `wf dev` starts everything locally with one command.
- Three examples: hello world, a payment saga and an ETL pipeline.
- A Dockerfile and a compose setup.
- Apache 2.0 licence.

### Known limitations

- Nothing is published yet. Run it from a clone, or build the image yourself.
- `wf dev` is the only command that serves the API, and it doesn't turn on tracing or quotas.
- A review after the release found bugs in replay and in the task queue. They are listed in `docs/process/REVIEW.md` and will be fixed in 0.1.1.

[0.3.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.3.0
[0.2.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.2.0
[0.1.1]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.1.1
[0.1.0]: https://github.com/utkutvskin/durable-execution-engine/releases/tag/v0.1.0
