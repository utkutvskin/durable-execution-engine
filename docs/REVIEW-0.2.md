# Review of v0.2.0

Written on 2026-11-30 from three independent reviews of the code at `b9f7057` (correctness, architecture and process, product and release). Two of them ran the code on Postgres 16: the full suite was green (222 files, 1,740 tests), the quick start worked, and a payment saga survived `kill -9`. Days 61-90 in `docs/BACKLOG.md` are planned from this file. A day that names a finding reads its entry here first.

The safety core holds for at-least-once execution: `record_workflow_task` is idempotent on the task key and the expected sequence under the run lock, each step has one recorded outcome, and the dead letter and `step_failed` are written in one transaction. The weak side is liveness under concurrency, tests that prove less than their names claim, a hot path that pays for every feature, and a product nobody can install yet.

## Findings

### R1. A superseded decision is dropped (high)

On `ConcurrencyError` the workflow task handler reports `superseded` and returns, so the worker acks the task (`packages/worker/src/engine/task-handler.ts`, the `ConcurrencyError` branch; `worker.ts`, ack). The TSDoc assumes "whoever wrote the newer event also enqueued the task that sees it". `AttemptLog.recordFailure` appends `step_attempt_failed` and enqueues no workflow task (`packages/core/src/retry/attempt-log.ts`). A signal, cancel, update or child result that triggered the dropped task is then ignored until the retrying step settles, which can take hours with a long retry policy, and update callers time out meanwhile.

### R2. No lock hierarchy (high)

Run locks are taken implicitly: the BEFORE trigger on task insert and update locks the run (`migrations/0031_one_pending_workflow_task.up.sql`), and the slot release takes an advisory lock (`0027`). Four deadlocks were found by CI and fixed one pair at a time (`7fd01e7`, `ab218c8`, `09afe0c`, the day 56 partition key). One inversion remains by lock analysis: the timer scheduler locks timers `for update` and then runs `for no key update` (`packages/core/src/timers/timer-scheduler.ts`), while `purge_closed_runs` locks runs and then deletes timers (`migrations/0035_closed_run_retention.up.sql`). Closing a run does not cancel its timers, so a due timer of a run being purged deadlocks. Postgres aborts one side and the next tick retries, so nothing is lost, but this is the class of failure behind the red CI runs of days 56 to 58.

### R3. Nothing is installable (high)

The `@dee` scope on npm belongs to another account: the `v0.2.0` release run failed with `E404` on `@dee/core` and published nothing. The image is on GHCR. See `docs/DEFERRED.md`, "The v0.2.0 tag and its release run".

### R4. Red CI is found late (high)

Red runs on `main` surfaced a day late twice and once went unrecorded (`STATE.md`, days 56 to 58). The races behind them pass locally and fail only when the runner is slow.

### R5. The waiting marker is written after commit, without fencing (medium)

`markWaiting` runs after the decision commits, unconditionally (`task-handler.ts`, `recovery/run-waiting.ts`). A slow worker can overwrite a newer decision's marker, and a crash between commit and marker write leaves a stale one. The janitor's stalled predicate skips any run with `waiting_on` set (`recovery/janitor.ts`), so recovery is off for that run.

### R6. Shutdown and step timeouts double-run steps (medium)

`drop()` aborts, waits `abortGraceMs`, then nacks with no delay even when the handler has not settled (`packages/worker/src/worker.ts`). Another worker starts the step while the first still runs its side effects. A step `timeoutMs` races the handler and leaves the timed-out attempt running while the retry starts (`retry/step-task-processor.ts`). Every deploy can double-run a long step.

### R7. Tests prove less than claimed (medium)

Several negative assertions follow fixed sleeps and pass vacuously on a slow machine (`retention.integration.test.ts`, `rate-limits.integration.test.ts`). The "worker killed" tests sever the pool and then stop gracefully. The chaos suite's kill is a checkpoint, not a SIGKILL; it has no Postgres restart, and its workloads never cover children, continue-as-new, updates, events, reset or batches. Three parallel copies of the engine suites fail `batch.integration.test.ts` ("terminates 1,000 runs exactly once ... worker killed") on the 30 s timeout. Most days of 41 to 59 wrote the code before its tests.

### R8. The headline benchmark measures a synthetic path (medium)

The benchmark's recorder path takes 14 statements per three-step run; the engine path takes 86 (`docs/BENCHMARKS.md`). All numbers come from one four-core machine.

### R9. Every poll pays for every feature (medium)

One dequeue CTE crosses all namespaces and task types with a correlated `max(lease_seq)` per lane, counts concurrency slots per candidate, checks stickiness, and is followed by a pause query (`packages/core/src/queue/task-queue.ts`). A `rows 10` planner hint keeps it fast (`migrations/0036_dequeue_lane_estimate.up.sql`). An empty poll probes every namespace.

### R10. Duplicate paths with different semantics (medium)

There are four start paths (`insert_run`, the `start_workflow` SQL function, the embedded `startWorkflow`, the API run service) and two decision write paths (a SQL function for simple decisions, TypeScript side effects for children, timers, search attributes and continue-as-new). Debounce, singleton, encryption and priority are API-only (`docs/DEFERRED.md`, days 37, 49, 51, 58).

### R11. The product does not explain itself (medium)

The README opens with a list of about 60 features and shows no code, no reason to pick the project and no case where it is the wrong choice. Quick start step 5 fails while step 2's `wf dev` is still running, because both share the default queue. After a hard crash a run stalls about 60 s on the sticky claim. Docs and examples teach the string-named `ctx.step<string>("hello.build-greeting", ...)` instead of the typed definition reference. Applications have no client package with a run handle.

### R12. The public surface is too wide (medium)

`api-reports/dee-core.api.md` has 587 declarations, none marked experimental, and exports internals such as `runDecisionLoop` and `createLiveSession` that `docs/STABILITY.md` then promises to keep. Factories run 460 to 630 lines (`createReplayContext` in `decision-loop.ts`, `createRunService`, `createRoutes` in a 1,875-line `routes.ts`), and lint has no length cap.

### R13. Smaller gaps (low)

The worker's clock sets a timer's `fireAt` and the scheduler host's clock judges it due (`workflow/decision-loop.ts`). Leader liveness is `select 1`, which does not prove the advisory lock is still held (`packages/worker/src/leader-election.ts`). Step results are not fenced by the lease token, only the ack is (`migrations/0037_partitioned_run_events.up.sql`).

## Feature triage for days 61-90

| Decision               | Features                                                                                                                                                                                                                                    | Rule                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Keep and invest        | event store, replay and non-determinism checks, task queue, retries and DLQ, timers, signals, queries, updates, children, continue-as-new, cancellation, schedules, versioning, idempotent recorder, API keys, retention, invariant checker | the roadmap lands here                                            |
| Keep, simplify         | sticky execution, wake-ups                                                                                                                                                                                                                  | measure stickiness on the engine path; wire wake-ups or drop them |
| Freeze as experimental | priorities, concurrency keys, rate limits, debounce and singleton starts, pauses, search attribute range queries, reset and fork, batches, payload encryption, audit log                                                                    | `@experimental` in TSDoc, no new edges                            |
| Stop extending         | read replicas, partitioned history and archival                                                                                                                                                                                             | keep the migrations, add nothing                                  |
| Don't start            | the v0.3 candidates in `docs/ROADMAP.md`                                                                                                                                                                                                    | not before day 90                                                 |
