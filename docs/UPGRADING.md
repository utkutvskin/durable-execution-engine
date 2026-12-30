# Upgrading

Every minor version of a `0.x` release may change the database and the public API. This page has one section per minor version, newest first. Each one takes a database with open runs to the next version without losing a run, and each is proven by a test on a database that the old release itself recorded.

- [From 0.2 to 0.3](#from-02-to-03)
- [From 0.1 to 0.2](#from-01-to-02)

A database at 0.1 can go to 0.3 in one step: `wf migrate up` applies the migrations of both versions in order, and `test/upgrade/upgrade-from-v0.1.1.test.ts` finishes a 0.1 database with the engine of today. Read both sections first, back up once, and stop every 0.1 process before you migrate.

## From 0.2 to 0.3

Runs that wait for a signal, an event, an update, a timer, a child, a step retry or a debounce window carry on after the upgrade, and so does a run whose step was cut off with its worker. Steps that already finished are not run again.

### What 0.3 changes in the database

v0.3.0 adds 12 migrations, `0040_cancel_timers_at_close` to `0051_workflow_task_lookup_plans`, to the 39 of v0.2.0. None of them rewrites `run_events` or another large table, so they are short. Most replace database functions. These are the ones that you can notice:

| Migration                                 | What it does                                                                                                                                                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0040_cancel_timers_at_close`             | Closing a run now cancels its pending timers in the same transaction. The migration also cancels the timers that 0.2 left pending on closed runs. They would have fired without effect.                     |
| `0042_worker_heartbeats`                  | Adds the table `worker_heartbeats`. Every engine writes one row per second into it, so that other workers notice a dead worker within seconds.                                                              |
| `0046_drop_pending_workflow_task_trigger` | Drops the trigger that merged the pending workflow tasks of a run. The functions of `0045` do it instead. The unique index stays, so SQL of your own that inserted workflow tasks now fails on a duplicate. |
| `0050_start_run`                          | Replaces the SQL function `start_workflow` with one that takes more optional parameters after the old five. Calls with the old arguments keep working.                                                      |

`0050` drops the old `start_workflow` and creates the new one, so privileges you granted on it are gone. If you call it from a role that needs `grant execute`, grant it again. A view or a function with a SQL-standard body that depends on the old one stops the migration with an error: drop it first and create it again afterwards. Triggers and PL/pgSQL functions look it up by name and need no change.

### 0.2 and 0.3 processes cannot run side by side

The 0.3 migrations remove a function that every poll of a 0.2 worker calls (`0049_drop_dequeue_lane_namespaces`) and the trigger its writes rely on (`0046`). Once they are applied, no 0.2 worker can take a task and a 0.2 API can fail its writes. Stop every 0.2 process, migrate, then start the 0.3 processes. A rolling restart across 0.2 and 0.3 is not supported.

### Changes to your code

Workflow code and recorded histories need no change: the event format is still version 1 and 0.3 adds no event type. Code that wires the engine together may need some:

- **Imports of internals.** `@dee/core`, `@dee/worker` and `@dee/api` now export only what `docs/STABILITY.md` covers. The rest (the event store, the decision loop, the task queue, `createWorker`, `createRunService`, `createApiHandler`, the invariant checker and more) moved to `/internal` entry points, for example `@dee/worker/internal`. Changing the import path is enough for nearly all of them, but nothing in `/internal` is stable. If you need one of these names for normal use, please open an issue.
- **`@dee/cli`** is a command line and no longer a library: it exports `WorkflowModule` and nothing else besides its name.
- **`createApiServer`** no longer takes `service`, `quotaGuard`, `auditLog` and `admin`, and no longer returns `routes` and `auditLog`. Mount the returned `listener` or use the returned `server`.
- **The example packages** export step definitions instead of `STEP_TYPES`.

Two changes in behavior matter if your steps run long:

- A step that is still running when the shutdown timeout runs out is no longer handed to another worker at once. Its lease has to expire first (30 seconds by default), so the step does not run twice at the same time.
- The retry of a step that hit its `timeoutMs` starts once the timed-out attempt has settled. A handler that ignores its abort signal therefore delays its own retry. Pass `context.signal` on to what the step calls.

### Steps from 0.2 to 0.3

1. **Check your workflows against 0.3.** Export a few open and closed runs of each workflow type with `wf history export <runId> --out <file>` and replay them with the 0.3 command line: `npx wf replay --module <path> <file...>`. Every line must say `ok`.
2. **Fix the imports** the section above names, and compile your program against 0.3.
3. **Stop every 0.2 process** with `SIGTERM`. A worker finishes the tasks it holds. A step of a worker that was killed instead is retried once its lease expired, from its last heartbeat.
4. **Back up the database.** `pg_dump --format=custom --file=dee-0.2.dump "$DATABASE_URL"`. Restoring this dump is the way back to 0.2.
5. **Apply the migrations with 0.3.** `npx wf migrate up`. It prints `0040_cancel_timers_at_close` to `0051_workflow_task_lookup_plans`.
6. **Start the 0.3 processes** and watch the open runs continue with `npx wf run list --status RUNNING`. Timers and debounce windows that ended while nothing ran fire at once.

### After the upgrade to 0.3

- The metric `dee_leader` says which engine leads the background loops of a queue. The Grafana dashboard in `docs/grafana/` shows it.
- A log line `zombie attempt` names a step that was still running after its lease had ended. Its side effects may have happened twice, so check that step's shutdown timeout and its abort signal.
- Priorities, concurrency keys, rate limits, debounced and singleton starts, pauses, reset and fork, batches, payload encryption and the audit log are marked experimental now. They work as before, but may change in any release (`docs/STABILITY.md`).

### How the 0.2 upgrade is tested

`test/fixtures/upgrade-v0.2.0/fixture.json` was recorded by the v0.2.0 code itself (`test/fixtures/upgrade-v0.2.0/record.sh`). It holds these runs:

- one waiting for a signal after its first step, one sleeping on a timer, one waiting for a step retry, and a parent waiting for a child that waits for a signal,
- one waiting for an external event, and one that took an update under 0.2 and waits for the next,
- one whose step was running, with a recorded heartbeat, when its worker lost the database,
- one still queued, and a debounced start whose window had not ended,
- one that completed, and one that was terminated and left a pending timer.

`test/upgrade/upgrade-from-v0.2.0.test.ts` restores those rows into a schema at the v0.2.0 migrations (it first checks that the shipped files are byte for byte the ones v0.2.0 applied), migrates it, and lets the engine of today finish every open run. It checks the results, that no finished step ran again, that the cut-off step got its heartbeat details back, that the api key still works, that the invariant checker finds nothing before and after, and that every history replays.

## From 0.1 to 0.2

This guide takes a database and its processes from v0.1.1 (or v0.1.0) to v0.2.0 without losing a run that is still open. Runs that wait for a signal, sleep on a timer, wait for a child, wait for a step retry or sit in the queue all carry on after the upgrade, and steps that already finished are not run again.

The guide is checked by a test: `test/upgrade/upgrade-from-v0.1.1.test.ts` restores a database that the v0.1.1 engine left behind, applies the 0.2 migrations and lets the 0.2 engine finish every run (see [How the 0.1 upgrade is tested](#how-the-01-upgrade-is-tested)).

### What 0.2 changes in the database

v0.2.0 adds 19 migrations, `0021_start_workflow_function` to `0039_reset_and_batches`, to the 20 of v0.1.1. They are applied in order by the same runner as before (`wf migrate up`). Three of them change existing rows rather than only adding tables, columns and indexes:

| Migration                        | What it does to existing data                                                                                                                                                                                                                                                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0031_one_pending_workflow_task` | Merges the pending workflow tasks of a run into one, so a run has at most one decision waiting.                                                                                                                                                                                      |
| `0037_partitioned_run_events`    | Turns `run_events` into a table partitioned by the day each run was created. The old rows stay where they are, as the partition `run_events_legacy`, after a pass that writes each event's `run_created_at`. This pass takes time in proportion to the number of events (see below). |
| `0038_key_scopes_and_audit_log`  | Gives every existing api key the scope `admin`, which keeps it working exactly as before. New keys need a scope.                                                                                                                                                                     |

Every migration runs in its own transaction, so one that fails leaves the database at the previous one, and running `wf migrate up` again continues from there.

`0037` holds a lock on `run_events` while it rewrites it. On the 4-core machine of `docs/BENCHMARKS.md`, a database of 100,000 runs and their events converts in about 15 seconds (`packages/worker/src/engine/partition-migration.integration.test.ts`). Plan the downtime from the number of rows in `run_events`.

### 0.1 and 0.2 processes cannot run side by side

A v0.1 worker or API writes `run_events` without the partition key that `0037` makes mandatory, and it does not know the SQL functions the 0.2 hot paths call. Once the 0.2 migrations are applied, every v0.1 process fails its writes. A rolling upgrade across 0.1 and 0.2 is therefore not supported: stop every v0.1 process, migrate, then start the 0.2 processes. Within 0.2, the usual rolling restart of `docs/DEPLOYMENT.md` applies again.

### Steps from 0.1 to 0.2

1. **Check the history of your workflows against 0.2.** Export a few open and closed runs of each workflow type with `wf history export <runId> --out <file>` while 0.1 is still running, and replay them against your workflow module with the 0.2 command line: `npx wf replay --module <path> <file...>`. Every line must say `ok`. The event format did not change in a way that breaks replay, but your own workflow code may have changed since those runs started; `docs/VERSIONING.md` explains how to change it safely.
2. **Stop every v0.1 process.** Send `SIGTERM` to each worker and API process, or `docker compose --profile engine stop api worker`. A worker finishes the tasks it holds and releases its leases. A process that was killed instead leaves its leases behind; the 0.2 janitor reclaims them after the visibility timeout, so nothing is lost either way, it only takes longer.
3. **Back up the database.** `pg_dump --format=custom --file=dee-0.1.dump "$DATABASE_URL"`. The down migrations exist, but restoring this dump is the way back to 0.1.
4. **Apply the migrations with 0.2.** `npx wf migrate up` (or `docker compose --profile engine run --rm migrate` with the 0.2 image). It prints each migration it applies, `0021_start_workflow_function` to `0039_reset_and_batches`. Running it again prints `nothing to apply, the schema is current`.
5. **Start the 0.2 processes.** `wf serve` and `wf worker` refuse to start on a schema that is behind and name `wf migrate up`, so a forgotten step 4 is caught here.
6. **Watch the open runs continue.** `npx wf run list --status RUNNING` lists the same runs as before the upgrade. Timers that came due while nothing ran fire at once, step retries whose backoff ended run, queued runs start, and runs waiting for a signal or a child keep waiting until it comes.

### After the upgrade to 0.2

- **Api keys.** Every key you had is an `admin` key now. Issue keys with the scope each client needs (`wf keys issue <namespace> --scope read`, `operate` or `admin`, optionally `--expires-in`) and revoke the old ones with `wf keys revoke <keyId>`. Issuing a key no longer creates its namespace: create it first with `wf namespace create`. `wf serve` and `wf dev` still create the namespace of the key they register.
- **Partition maintenance** runs on the elected engine by default. It creates the next days' partitions of `run_events` and drops a day only after retention has purged every run of that day. Without a retention policy nothing is ever dropped. `docs/CONCEPTS.md` explains both.
- **New optional settings.** Payload encryption (`WF_ENCRYPTION_KEYS`), a read replica (`DATABASE_READ_URL`), archives of dropped partitions (`--archive-dir`) and wake-up notifications are all off until you set them. `docs/DEPLOYMENT.md` lists them. Turning encryption on later is safe: payloads written before stay readable.
- **The audit log** starts empty and records admin and operator actions from the upgrade on.

### How the 0.1 upgrade is tested

`test/fixtures/upgrade-v0.1.1/fixture.json` was recorded by the v0.1.1 code itself: `test/fixtures/upgrade-v0.1.1/record.sh` checks out the commit of `chore(release): v0.1.1`, runs the v0.1.1 engine against a fresh schema with the workflows of `test/fixtures/upgrade-v0.1.1/workflows.ts`, stops it with these runs open, and dumps every table:

- a run waiting for a signal after its first step,
- a run sleeping on a durable timer,
- a parent waiting for a child, and the child waiting for a signal,
- a run whose step failed and waits for its retry,
- a run that was started after the engine stopped and is still queued,
- and one run that completed before the upgrade.

The test restores those rows into a schema migrated with the v0.1.1 migrations (it first checks that the shipped files are byte for byte the ones v0.1.1 applied), runs `migrateUp` to the current schema, and then checks that the invariant checker finds nothing, that the v0.1.1 api key authenticates as an `admin` key, that today's engine completes every open run with the expected results while the steps that finished under v0.1.1 are not run again, and that every history, old and new, replays against the workflow code.
