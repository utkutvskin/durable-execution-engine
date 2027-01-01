# Durable Execution Engine: Development Backlog

This file lives at `docs/BACKLOG.md`. Each session reads this file, then `STATE.md`, does only that day's scope, then commits and pushes.

The backlog has 120 days. Days 1 to 30 built v0.1.0, days 31 to 60 v0.1.1 and v0.2.0, days 61 to 90 v0.3.0. Days 91 to 120 build v0.4.0 and continue straight on from day 90: a session whose last `DONE` entry in `STATE.md` says `Completed day: 90` works on day 91.

**Stack (fixed):** TypeScript (strict), Node 22, PostgreSQL 16, pnpm workspaces, Vitest, Docker Compose.
**Monorepo packages:** `packages/core`, `packages/worker`, `packages/api`, `packages/cli`, `apps/ui`, `examples/`.

---

## SECTION A: AGENT OPERATING INSTRUCTIONS

### A1. Session start sequence (every day, no exceptions)

1. `git checkout main && git pull --ff-only`
2. Read `docs/CONVENTIONS.md` in full. It defines the owner's standing writing and commit preferences. This step is never skipped: it must happen before writing any commit message, PR description, code or document. Where this file and the backlog disagree on how something is written, `docs/CONVENTIONS.md` wins.
3. Read the most recent entry in `STATE.md`. If the `BLOCKER` field is filled in, clearing that blocker is the first and highest-priority task of the day. Do not move on to the day's own scope before the blocker is cleared.
4. Read the workflow runs of the repository through the GitHub tools: the push runs of the last pushed commit and every scheduled run since the last session (`chaos-nightly`, `deadlock-gate`, `verify-under-load`). Do this before writing any code. A red run is a blocker even when `STATE.md` does not name it: it is cleared before the day's own scope, the same way as step 3.
5. Find today's day number in `docs/BACKLOG.md` (the last completed day in `STATE.md` + 1). Read only that day's block.
6. Verify the baseline: `pnpm install && pnpm run verify`. If it is red, the first task of the day is turning the baseline green, and that is written into `STATE.md`.
7. Split the day's scope into 3-6 subtasks, write them into `STATE.md` as `IN_PROGRESS`, do not commit.
8. Write the logs of long runs (`verify`, chaos, load copies) under `.logs/` in the repository, which git ignores, not under `/tmp`: files under `/tmp` can be removed while a session still needs them.

### A2. Session close sequence

1. `pnpm run verify` must be green (lint + typecheck + unit + integration).
2. Each of that day's "Done when" items must have a test or a runnable command that proves it. An item without proof does not count as complete.
3. Update `STATE.md`: the completed day, the files added, the technical decisions taken, the blocker if there is one, the note handed off to tomorrow.
4. If a new architectural decision was taken, add it to `docs/DECISIONS.md` in ADR format (Context / Decision / Consequence).
5. Make the commits, push to `main`. Then read the CI result of the pushed commit through the GitHub tools (the workflow runs of the repository). A red run is a `BLOCKER` in `STATE.md`, and it is the first task of the next session. No `day-NN` tag: this repository does not use daily tags, `STATE.md`'s `Completed day` field and the commit history are the record of progress. This does not apply to the release tags: `v0.1.0` on day 30, `v0.1.1` on day 40, `v0.2.0` on day 60 and `v0.3.0` on day 90. Agent sessions cannot push tags; the owner pushes them.

### A3. Commit rules

- Conventional commits: `feat(core): ...`, `fix(worker): ...`, `test(api): ...`, `chore(ci): ...`, `docs: ...`
- Commit messages, PR text, and documents follow `docs/CONVENTIONS.md` — English, lowercase, no AI attribution line.
- 8-15 commits per day for the day's own scope, each one logical change that a reviewer can read in a few minutes. The commit names listed under a day are the minimum shape, not the full list: split them further. Commits that clear a blocker or a red run (A1 steps 3 and 4) do not count toward the 15; the handoff note in `STATE.md` gives the two counts apart.
- Split along these lines, in this order where they apply:
  - the reproducing test, committed as `test.fails(...)` so it passes while the bug exists (`test(core): ...`);
  - each preparatory refactor that changes no behavior, on its own (`refactor(core): ...`);
  - a migration, on its own (`feat(core): ...` or `fix(core): ...` naming the migration);
  - the fix or feature, one commit per package it touches, and the commit that makes the reproducing test pass turns `test.fails` into `test` in the same commit;
  - further tests, one commit per behavior they cover;
  - API reports (`chore: ...`), each document (`docs: ...`), and CI changes (`chore(ci): ...`), each on its own;
  - an ADR on its own (`docs: adr-NNNN ...`).
- A commit never mixes a refactor with a behavior change, or code in two packages for unrelated reasons.
- No padding: a commit that only reformats, renames for no reason or splits one change into halves that cannot be reviewed apart is forbidden. A single giant commit is forbidden too.
- Every commit must compile and pass the tests on its own. This is why a reproducing test lands as `test.fails` first.
- The last commit of the day always contains the `STATE.md` update and its message is `chore(state): day NN complete`.
- `git push --force` and history rewrites are strictly forbidden.

### A4. Failure protocol

If the day's scope is not finished, do not push broken code to `main`. Instead:

1. Commit the work to a `wip/day-NN` branch and push that branch.
2. On `main`, commit only the `STATE.md` update: write into the `BLOCKER` field what you got stuck on, in which file, which test is red, and the two approaches you tried.
3. Do not advance the day number. The next session continues with the same day number and picks the work back up from the `wip/day-NN` branch.
4. If the same day is blocked twice in a row, reduce that day's scope to the smallest working vertical slice, move the rest into `docs/DEFERRED.md`, and close it that way.

### A5. Scope discipline

- Do not do tomorrow's work today. If the day finishes early, pick from the spare task pool in section C.
- Do not loosen or delete the "Done when" items of previous days. If a criterion is wrong, write an ADR with the rationale into `docs/DECISIONS.md`, then change it.
- What is in `docs/OUT_OF_SCOPE.md` is not done in v0.1: distributed consensus, a custom storage engine, gRPC, a Kubernetes operator, multi-region.
- Do not commit secrets or credentials. Only `.env.example` is updated.
- Before adding a new third-party dependency, write the rationale into `STATE.md`. Prefer an existing package for cryptography, date/time and the queue; write the core runtime logic yourself.

### A6. Quality bar

- No feature without a test. At least 5 meaningful new tests are added every day.
- Every time-related test uses a fake clock, no test waits with `sleep`.
- Integration tests run against a real Postgres (Testcontainers or an ephemeral schema on compose).
- Using `any` is forbidden, use `unknown` + narrowing. `@ts-expect-error` only on a line that carries its reason.
- Every function added to the public API has a TSDoc comment.
- No comments inside function bodies. TSDoc on exported symbols is required and does not count as one. See section 3 of `docs/CONVENTIONS.md`.

---

## SECTION B: THE BACKLOG, DAYS 1-30 (v0.1)

### PHASE 1: FOUNDATION (Days 1-3)

#### Day 1: Monorepo skeleton and CI

**Goal:** An empty but fully set up development environment.
**Scope:** pnpm workspaces, TypeScript strict config, ESLint + Prettier, Vitest setup, `docker-compose.yml` (Postgres 16), the `pnpm run verify` script (lint + typecheck + test), GitHub Actions CI, `.env.example`, a `README.md` skeleton, the initial `STATE.md` and `docs/DECISIONS.md` files.
**Done when:** On a clean checkout, `pnpm install && docker compose up -d && pnpm run verify` comes back green in one go. CI runs on push and is green.
**Commit:** `chore(repo): bootstrap monorepo`, `chore(ci): add verify pipeline`

#### Day 2: Database schema and migration infrastructure

**Goal:** The shape of the persistence layer.
**Scope:** Your own simple migration runner or `node-pg-migrate`. Tables: `namespaces`, `workflow_runs`, `run_events`, `tasks`, `timers`, `step_results`. Indexes and constraints: unique on `run_events(run_id, sequence_number)`, a partial index on `(state, visible_at)` on `tasks`. Test harness: a helper that opens an isolated schema for every test file.
**Done when:** `pnpm migrate:up` and `pnpm migrate:down` run idempotently. When two test files run at the same time they do not see each other's data (isolation test).
**Commit:** `feat(core): database schema and migrations`

#### Day 3: Event store and optimistic concurrency

**Goal:** An append-only event log, the single source of truth.
**Scope:** The `EventStore` interface: `append(runId, expectedSeq, events[])`, `read(runId, fromSeq)`. A discriminated union for event types and schema validation (zod). `ConcurrencyError` on a conflict. A `Codec` interface for payload serialization (v0: JSON).
**Done when:** Of two concurrent appends with the same `expectedSeq`, exactly one succeeds and the other gets a `ConcurrencyError` (stress test with 50 parallel attempts). The event log is never updated or deleted on any code path.
**Commit:** `feat(core): append-only event store with optimistic concurrency`

---

### PHASE 2: RUNTIME CORE (Days 4-8)

#### Day 4: Workflow DSL and command model

**Goal:** The API surface the user will write against.
**Scope:** `defineWorkflow`, `ctx.step()`, `ctx.sleep()`, `ctx.now()`, `ctx.random()`, `ctx.uuid()`. Command types: `ScheduleStep`, `StartTimer`, `CompleteRun`, `FailRun`. A registry for workflow and step registration. No persistence yet, everything in memory.
**Done when:** A three-step example workflow runs in memory and produces the correct command sequence. `ctx.now()` and `ctx.random()` do not call `Date.now()` and `Math.random()` directly, they are fed from an injected source (proven by a test).
**Commit:** `feat(core): workflow dsl and command model`

#### Day 5: Decision loop and replay engine

**Goal:** Rebuilding state from the event log.
**Scope:** Decision loop: feed in the history, run the workflow function from the start, serve the results of completed steps from the history, stop at the first incomplete point and collect the new commands. Put the promise scheduler into a deterministic order (there must be no micro-task leak).
**Done when:** Three consecutive replays over the same history produce an identical command sequence. Given a partial history (2 of 3 steps complete), only the third step's command is produced.
**Commit:** `feat(core): deterministic replay decision loop`
**Forbidden:** Do not touch persistence today, the input is still the in-memory history array.

#### Day 6: Non-determinism detection and the replay test harness

**Goal:** Making silent corruption impossible.
**Scope:** Comparison of the command produced during replay against the record in the history, `NonDeterminismError` on a mismatch (at which sequence, what was expected and what was found). `test/fixtures/histories/*.json` for recorded history fixtures and a harness that runs them as a batch. A sandbox check that catches forbidden API usage (a direct `Date`, `Math.random` or `setTimeout` call inside a workflow must raise an error).
**Done when:** When deliberately modified workflow code is replayed against an old history, it throws an explanatory `NonDeterminismError`. An example that calls `Date.now()` in a workflow body is tested and rejected.
**Commit:** `feat(core): non-determinism detection`, `test(core): recorded history harness`

#### Day 7: Step execution contract and payload codec

**Goal:** Side effects (activities) in a defined and portable form.
**Scope:** Input/output schema via `defineStep`, a step timeout field, error serialization (including the stack, preserving its type), a large payload limit and a compression hook on `Codec`, a sensitive field masking hook.
**Done when:** When the custom error class thrown by a step is serialized and read back, its type and message are preserved. A payload over 1 MB gives an explicit `PayloadTooLargeError`.
**Commit:** `feat(core): step contract and payload codec`

#### Day 8: Run projection and state machine

**Goal:** Readable run state from the event log.
**Scope:** The `workflow_runs` projection, states: `RUNNING`, `COMPLETED`, `FAILED`, `TIMED_OUT`, `CANCELLED`, `TERMINATED`. A table of permitted transitions, an error on an invalid transition. The projection being rebuildable from the event log from scratch (`rebuildProjection`).
**Done when:** When the projection table is deleted entirely and rebuilt from the event log, it is identical to its previous state (property-based test, 200 random event sequences). A new command cannot be applied to a run in a terminal state.
**Commit:** `feat(core): run projection and state machine`

---

### PHASE 3: DISTRIBUTION AND DURABILITY (Days 9-13)

#### Day 9: Task queue

**Goal:** Distributing the work to the workers.
**Scope:** Dequeue with `SELECT ... FOR UPDATE SKIP LOCKED`, visibility timeout, `enqueue` / `ack` / `nack` / `extend`, task types (`WORKFLOW_TASK`, `STEP_TASK`), a namespace-based task queue name.
**Done when:** When 8 parallel consumers process 1000 tasks, no task is handed to two consumers at the same time and none is lost. A task that is not acked becomes visible again after the visibility timeout.
**Commit:** `feat(core): task queue with skip-locked dequeue`

#### Day 10: Idempotency and the single-write guarantee

**Goal:** Correctness under at-least-once delivery.
**Scope:** A `(run_id, step_id, attempt_key)` unique constraint on `step_results`, the step result and the event write being atomic in a single transaction, returning the existing result on redelivery, the same protection on workflow tasks as well.
**Done when:** When the same step task is deliberately delivered 5 times, exactly one result is written to the event log no matter how many times the step body runs. A write cut off in the middle of a transaction leaves no partial record.
**Commit:** `feat(core): idempotent step result recording`

#### Day 11: Worker process, lease and heartbeat

**Goal:** Holding long-running work safely.
**Scope:** The worker poll loop, a concurrency limit, lease renewal via heartbeat, `WorkerOptions` (queue, concurrency, poll interval), backoff while waiting on an empty queue, graceful shutdown (on SIGTERM take no new tasks, finish the current ones, drop them on timeout).
**Done when:** A 60-second step that heartbeats is not handed over to another worker despite a 10-second visibility timeout. After SIGTERM the running tasks complete and the process exits cleanly (exit code 0).
**Commit:** `feat(worker): poll loop, lease renewal and graceful shutdown`

#### Day 12: Crash recovery

**Goal:** The engine's real promise.
**Scope:** A janitor task that reclaims orphaned leases, worker identity and version stamp, detection of runs left half-finished, recovery metrics, a test infrastructure that sets up `SIGKILL` scenarios (starting the worker as a separate process and killing it).
**Done when:** A second worker takes over the work of a worker killed with `SIGKILL` right in the middle of a step and finishes the flow with the correct result. In a 20-repetition chaos test all runs reach a terminal state, none is left lost.
**Commit:** `feat(worker): crash recovery and lease reclaim`

#### Day 13: Retry policies and dead letter

**Goal:** Predictable behavior in the face of errors.
**Scope:** `RetryPolicy` (initialInterval, backoffCoefficient, maxInterval, maxAttempts, jitter), `NonRetryableError`, step-level and workflow-level timeout, attempts being written to the event log, the `dead_letters` table and a requeue function.
**Done when:** Backoff intervals are asserted against the expected values with a fake clock. `NonRetryableError` is never retried. A step that exhausts its maximum attempts lands in the DLQ and can be requeued manually.
**Commit:** `feat(core): retry policies and dead letter queue`

---

### PHASE 4: TIME AND CONTROL FLOW (Days 14-18)

#### Day 14: Durable timers

**Goal:** `ctx.sleep()` in its genuinely durable form.
**Scope:** The `timers` table, the scheduler tick loop, a due timer turning into a workflow task, catch-up for the time that passed while the system was down, monotonic protection against clock drift and time going backwards.
**Done when:** In a run containing a 10-minute `sleep`, when the engine is shut down completely and brought back up 10 minutes later, the run advances immediately (with a fake clock). 500 overdue timers are processed in the correct order at startup.
**Commit:** `feat(core): durable timers and scheduler`

#### Day 15: Scheduled and recurring workflows

**Goal:** Cron capability.
**Scope:** The `schedules` table, cron expression parsing, time zone support, overlap policy (`skip`, `buffer_one`, `allow_all`), pause/resume, backfill of past triggers.
**Done when:** A `*/5 * * * *` definition starts exactly 12 runs when the fake clock is advanced by 1 hour. With the `skip` policy a new run does not start before the previous one finishes. A paused schedule never triggers.
**Commit:** `feat(core): cron schedules`

#### Day 16: Signals and queries

**Goal:** Interacting with a running run from the outside.
**Scope:** The `signalRun` API and its recording as an event, `ctx.waitForSignal(name)`, signal buffering (a signal that arrives while the run is not yet waiting is not lost), the first-completed wait via `ctx.select()`, side-effect-free point-in-time state reads via `queryRun`.
**Done when:** A signal sent before the run enters the wait is delivered when the run starts waiting. `select` branches to whichever of the two waits completes first and picks the same branch on replay. A query call writes nothing to the event log.
**Commit:** `feat(core): signals, buffering and queries`

#### Day 17: Cancellation and compensation (saga)

**Goal:** Reversible workflows.
**Scope:** The distinction between `cancelRun` and `terminateRun` (graceful vs hard), the cancellation scope and its propagation to substeps, `ctx.onCancel()` and compensation registration, waiting for the running step during cancellation, `CancelledError` semantics.
**Done when:** A cancelled saga runs the registered compensation steps in reverse order and closes in the `CANCELLED` state. `terminate` moves to `TERMINATED` immediately without running compensation. No new step is enqueued after cancellation.
**Commit:** `feat(core): cancellation scopes and compensation`

#### Day 18: Child workflows and fan-out/fan-in

**Goal:** Composition.
**Scope:** `ctx.startChild()` and `ctx.executeChild()`, the parent-child relationship and `parentClosePolicy`, a deterministic equivalent of `all` / `allSettled` for parallel steps, an upper bound on the number of children and backpressure.
**Done when:** A fan-out/fan-in run with 100 children completes with the correct aggregate result. When the parent is cancelled, the children with `parentClosePolicy: cancel` are cancelled too, while those with `abandon` keep running.
**Commit:** `feat(core): child workflows and parallel execution`

---

### PHASE 5: SCALE AND EVOLUTION (Days 19-21)

#### Day 19: continue-as-new and history compaction

**Goal:** Keeping the history of endlessly running workflows from bloating.
**Scope:** `ctx.continueAsNew(input)`, run chain and `first_run_id` tracking, a history size/event count threshold and warning, snapshot writing for old runs and event pruning (with a retention policy).
**Done when:** A 10,000-iteration loop workflow runs with constant memory and constant history size. The whole chain can be queried by a single `first_run_id`. After pruning, replay from the snapshot gives the correct result.
**Commit:** `feat(core): continue-as-new and history compaction`

#### Day 20: Sticky execution and replay cache

**Goal:** Performance: not replaying from scratch on every task.
**Scope:** A per-worker run cache (LRU), routing the same run to the same worker via a sticky queue, falling back to a full replay on a cache miss, sticky timeout and cache invalidation.
**Done when:** For a 500-step workflow, the total number of replays with the sticky cache on is at least 80% below the off state (measured with a benchmark test). When the cache is deliberately flushed, the result does not change.
**Commit:** `feat(worker): sticky execution cache`

#### Day 21: Workflow versioning

**Goal:** Being able to change the code without breaking running runs.
**Scope:** `ctx.patched(patchId)` and `ctx.deprecatePatch(patchId)`, writing patch decisions to the event log, the worker build id stamp, safe rejection on a version mismatch, a versioning guide document.
**Done when:** Runs that started on v1 code and were left half-finished complete without a `NonDeterminismError` once v2 code is deployed (proven with recorded history fixtures). New runs use the v2 branch.
**Commit:** `feat(core): workflow versioning with patch gates`

---

### PHASE 6: PRODUCT SURFACE (Days 22-26)

#### Day 22: HTTP API and authentication

**Goal:** Opening the engine to the outside.
**Scope:** The `startRun`, `signalRun`, `cancelRun`, `terminateRun`, `describeRun`, `listRuns`, `getHistory` endpoints. API key auth, namespace isolation (a mandatory tenant filter on every query), an idempotency key for start, OpenAPI schema generation.
**Done when:** Accessing namespace B's run with namespace A's key returns 404 (a test for every endpoint). Two `startRun` calls with the same idempotency key create a single run. The OpenAPI output passes schema validation.
**Commit:** `feat(api): rest endpoints with namespace isolation`

#### Day 23: Quotas, rate limiting and backpressure

**Goal:** Preventing the noisy neighbor problem.
**Scope:** A per-namespace rate limit (token bucket), concurrent run and pending task quotas, `429` and `Retry-After` on quota overrun, worker poll backpressure based on queue depth, poison pill protection (if the same task kills a worker N times, quarantine it).
**Done when:** A namespace that exceeds its quota gets `429` while another namespace keeps running unaffected. A task that keeps crashing the worker is quarantined after 3 attempts and does not block the queue.
**Commit:** `feat(api): quotas, rate limiting and poison pill protection`

#### Day 24: Distributed tracing

**Goal:** End-to-end visibility of a run.
**Scope:** OpenTelemetry integration, step and timer spans under the workflow span, carrying the trace context from the start call to the worker and to child workflows, not producing fake spans during replay, the sampling setting.
**Done when:** A run containing a child workflow appears in Jaeger as a single unbroken span tree (verified against the Jaeger set up with compose). Replayed steps do not produce duplicate spans.
**Commit:** `feat(observability): opentelemetry tracing`

#### Day 25: Metrics, logs and health endpoints

**Goal:** Operational readiness.
**Scope:** Prometheus metrics (queue depth, task latency histogram, retry rate, timer lag, active worker count, run state counters), structured JSON logs and correlation ids, the `/health` and `/ready` endpoints, an example Grafana dashboard JSON.
**Done when:** The `/metrics` output parses in Prometheus format and contains the expected 8 metrics (by test). With Postgres down, `/ready` returns 503 and `/health` returns 200. The dashboard JSON is in the repo.
**Commit:** `feat(observability): metrics, structured logs and health probes`

#### Day 26: Web UI

**Goal:** Observability through human eyes.
**Scope:** A run list (status, namespace, date, workflow type filters, pagination), a timelined event history on the run detail, an input/output/error viewer, live updates via SSE, sending a signal from the UI, cancellation and requeue from the DLQ.
**Done when:** A running workflow is seen advancing in the UI without a page refresh, branches on a signal sent from the UI, and can be cancelled from the UI (end-to-end test with Playwright).
**Commit:** `feat(ui): run explorer with live updates`

---

### PHASE 7: HARDENING AND RELEASE (Days 27-30)

#### Day 27: Chaos tests and the invariant checker

**Goal:** Proving correctness.
**Scope:** Fault injection suite: worker kill, DB connection loss and recovery, double delivery, shifting the clock forward and backward, slow disk simulation, network latency. Invariant checker: every run is either terminal or advancing, an unacked task is not lost, a step result is never written twice, the projection is consistent with the event log.
**Done when:** Each of the 6 failure scenarios runs 10 repetitions and there are zero invariant violations. The report is written into `docs/CHAOS_REPORT.md`.
**Commit:** `test(chaos): fault injection suite and invariant checker`

#### Day 28: Performance measurement and tuning

**Goal:** Speaking in numbers.
**Scope:** Benchmark harness (runs started per second, steps completed per second, end-to-end p50/p95/p99 latency), connection pool and batch size tuning, an index review for hot queries and `EXPLAIN ANALYZE` evidence, batching on event writes.
**Done when:** There are baseline figures measured on a single node and written into `docs/BENCHMARKS.md`. At least one concrete bottleneck has been identified and fixed, and the improvement shown with a before/after number.
**Commit:** `perf(core): query and batching optimizations`, `docs: benchmark results`

#### Day 29: CLI and example applications

**Goal:** Developer experience.
**Scope:** CLI: `wf dev` (Postgres + api + worker + ui in a single command), `wf worker`, `wf run start|signal|cancel|describe|list`, `wf migrate`. Two complete examples: a payment saga (reservation, capture, compensation) and an ETL pipeline (batch processing with fan-out, retry, cron).
**Done when:** On a clean machine `npx wf dev` brings the environment up and both examples run end to end with a single command. The examples' own tests run in CI.
**Commit:** `feat(cli): developer commands`, `docs(examples): payment saga and etl pipeline`

#### Day 30: Documentation, packaging and v0.1.0

**Goal:** A releasable product.
**Scope:** README (a 5-minute quick start), `docs/ARCHITECTURE.md` (with diagrams), `docs/CONCEPTS.md` (determinism, versioning, retry, idempotency), the API reference, production deployment notes, a multi-stage Dockerfile and the published image, `CHANGELOG.md`, the semver tag `v0.1.0`, `docs/ROADMAP.md`.
**Done when:** Someone seeing the repo for the first time can run a workflow in 5 minutes by following only the README (the steps verified in a clean container). The `v0.1.0` tag and the release note are published.
**Commit:** `docs: architecture and concepts`, `chore(release): v0.1.0`

---

## SECTION B, CONTINUED: DAYS 31-60 (v0.2)

Days 31 to 60 are planned from the review in `docs/process/REVIEW.md`. Read the section a day names before starting it. Every day that fixes a reviewed bug starts by writing the test that reproduces it, red, before touching the code. A bug that does not reproduce is recorded in `STATE.md` with the test that shows it, not silently skipped.

### PHASE 8: STABILIZATION (Days 31-40)

#### Day 31: Green CI and honest verification

**Goal:** CI on `main` is green and stays the measure of a finished day.
**Scope:**

- The e2e test reads Chromium from `PLAYWRIGHT_CHROMIUM_PATH`, and CI installs a browser for it. Locally the test is skipped with a visible message when no browser exists. It is never skipped in CI.
- Fix the two flakes in `test/e2e/explorer.e2e.test.ts`: waiting assertions instead of `count()`, and `pump()` retrying on `ConcurrencyError`.
- The `docker` job fails loudly when the health loop times out, and prints `docker logs` and the `/ready` body on failure. Fix the cause it reveals.
- Set `testTimeout` and `hookTimeout` in `vitest.config.ts`.
- Turn on `erasableSyntaxOnly`.
- Add `format:check` to `verify`.
- Move the actions to their current major versions.
- Add a step to A2: the session reads the CI result of its pushed commit through the GitHub tools, and a red CI run is a `BLOCKER`.
- Replace the real-time waits listed in `docs/process/REVIEW.md` section 1 with fake clock or event-driven waits, starting with `examples/hello`.
  **Done when:** Every CI job is green on the pushed commit, read back from GitHub. The e2e file passes 20 consecutive local runs. `grep` finds no `setTimeout`-based wait left in the files listed in the review, or each remaining one is named in `docs/DEFERRED.md` with its reason.
  **Commit:** `fix(ci): run the browser test and diagnose the image job`, `test: remove real-time waits`

#### Day 32: Deterministic context values and a tighter sandbox

**Goal:** Every value a workflow reads is the same on replay.
**Scope:**

- `ctx.now()` returns the time of the event that triggered the decision.
- `ctx.random()` and `ctx.uuid()` come from a PRNG seeded by the run id and a per-run counter, or from recorded marker events. The choice goes in an ADR.
- The non-determinism comparison compares canonical codec encodings, not `isDeepStrictEqual` on a live object.
- The sandbox also patches `Date` itself, `performance.now`, `crypto.randomUUID`, `setInterval` and `setImmediate`.
- A decision fails with a clear error when workflow code is still active after quiescence.
- Correct `docs/CONCEPTS.md` where it described recorded values.
  **Done when:**
- A run that calls `ctx.uuid()`, `ctx.random()` and `ctx.now()` and feeds them into step inputs completes through 5 decisions, with the system clock and random source, on both the cold and the sticky path.
- Inputs holding `undefined`, a `Date` and `-0` replay without `NonDeterminismError`.
- Each newly patched global has a test that proves it is refused inside a decision and works outside one.
  **Commit:** `fix(core): deterministic now, random and uuid on replay`, `fix(core): close sandbox gaps`

#### Day 33: Replay in history order and complete command matching

**Goal:** Replay takes the same path as the live run for every recorded history.
**Scope:**

- Feed recorded results to the handler in history order, draining microtasks between events, the way the live session does.
- Match all commands (step, timer with its duration, child, patch) in one ordered sequence.
- Fail the decision when recorded commands are left that the new code did not issue.
- Add a property-based test (fast-check) that generates workflows and event orderings and asserts that cold replay, sticky replay and the live run agree.
  **Done when:** Tests prove all of these:
- A signal handled in `.then()` before an awaited step takes the same branch live and on replay.
- A changed timer duration, a step swapped for a sleep, and a removed trailing step each raise `NonDeterminismError`.
- The property test runs 500 generated cases with no disagreement.
  **Commit:** `fix(core): replay events in history order`, `test(core): property test of replay equivalence`

#### Day 34: One terminal result per step and atomic step enqueue

**Goal:** No step ever has two terminal events, and no step waits on the janitor after a crash.
**Scope:**

- Under the run row lock, `recordStepResult` refuses a second terminal result for `(run_id, step_id)`. Back this with a unique index.
- Move the "already recorded" check into that transaction.
- Make dead-lettering and the ack one transaction.
- Enqueue the `STEP_TASK` of a `step_scheduled` event in the same transaction as the event. This closes the `docs/DEFERRED.md` entry.
- Remove the second client from `ensureStepTasks`.
- Release a client with `client.release(error)` on every failure path.
- Give the pool an acquire timeout.
  **Done when:**
- A test with a slow attempt 1 that lost its lease, a failed attempt 1 and a successful attempt 2 ends with exactly one terminal event, and cold and sticky replay agree.
- A crash injected between recording a decision and the old enqueue no longer delays the step.
- An engine with concurrency twice the pool size completes 50 runs with no deadlock.
- A client whose connection died is not reused.
  **Commit:** `fix(core): a step records one terminal result`, `fix(worker): enqueue step tasks in the decision transaction`

#### Day 35: Poison tasks, quarantine and idle runs

**Goal:** A bad task costs bounded work, and a run that is waiting costs no work.
**Scope:**

- Exponential nack delay from `task.attempts`, configurable in `startEngine`.
- A task that fails its handler N times is quarantined.
- `dequeue` counts a reclaimed lease and quarantines at the threshold.
- `NonDeterminismError`, `VersionMismatchError` and an unknown workflow type follow a documented policy: fail the run, or park the task for an operator. Write an ADR.
- The janitor tells a stalled run apart from one waiting on a signal, a child or a dead-lettered step, through a `waiting_on` marker or a `last_progress_at` column, with backoff on repeated recovery.
  **Done when:**
- A handler that always throws is retried with growing delays and quarantined after N tries.
- A task that crashes its worker is quarantined while two other workers are polling.
- Over 10 simulated minutes, a run waiting on a signal enqueues zero workflow tasks.
- A really stalled run is still recovered.
  **Commit:** `fix(worker): back off and quarantine poison tasks`, `fix(core): janitor ignores runs that are waiting`

#### Day 36: Queue routing, database time and step cancellation

**Goal:** Work goes to the pool that owns it, a lease means the same on every host, and a lost lease stops the step.
**Scope:**

- Add `queue_name` to `workflow_runs`.
- Timers, stalled recovery, schedules, signals, cancels, close and continue-as-new all enqueue to the run's queue. The scanning loops filter by queue.
- Lease, visibility and extend use the database's time.
- The step `AbortSignal` reaches step handlers. A failed heartbeat past the visibility timeout aborts the step. A shutdown timeout aborts before it nacks.
- Schedules get a catch-up policy (`latest_only` by default, `all` within a window).
- An invalid cron or time zone is reported as an error state, not as a silently disabled schedule.
  **Done when:**
- Two engines on different queues share one database and each run's timers, signals and recoveries reach only its own queue.
- A worker whose clock runs 30 seconds fast does not take a live lease.
- A hanging step is aborted when its lease is lost and does not run twice at the same time.
- A per-minute schedule offline for one simulated day starts one run under `latest_only`.
  **Commit:** `fix(core): route every task by the run's queue`, `fix(worker): abort steps that lost their lease`

#### Day 37: Workflow timeouts and failure propagation

**Goal:** A workflow can bound its own lifetime and react to a step that failed for good.
**Scope:**

- A run timeout and an execution timeout, driven by a durable timer. They are recorded through the recorder and close the run with `closeRunIfTerminal`, notifying the parent.
- A step that exhausts its retries raises a typed `StepFailedError` inside the workflow, so the workflow can compensate. Keep the dead letter entry for the operator; record the policy in an ADR.
- `step_failed` keeps the error type, `cause` and serializable details.
- Compensation errors are recorded, not swallowed.
- `sleep` rejects `NaN` and negative durations with a clear error.
- `queryRun` works on a compacted run.
  **Done when:** Tests prove all of these:
- A run with a 1 hour timeout on a fake clock ends `TIMED_OUT` and its parent sees it.
- A workflow catches an exhausted step and runs its compensation.
- A custom error class survives the round trip with its details.
- A failing compensation is visible in the history.
  **Commit:** `feat(core): run timeouts and catchable step failure`

#### Day 38: API, UI and CLI hardening

**Goal:** The reviewed surface defects from `docs/process/REVIEW.md` section 4 are closed.
**Scope:**

- **API:**
  - SSE gets a per-namespace stream cap and a maximum lifetime.
  - 500s are logged with the correlation id.
  - A malformed percent-encoding answers 400.
  - Unauthenticated requests are throttled per client address.
  - History and dead letters are paginated with a cursor, and dead letters are filtered by namespace in SQL.
  - `/metrics` is cached for a configurable interval and can require a bearer token.
  - The `workflow.start` span is ended on every path.
  - Starting a run validates the workflow type when a registry is given.
  - JSON responses get `nosniff`.
- **UI:**
  - The timeline deduplicates by sequence number.
  - The CSP gets `frame-ancestors`, `base-uri` and `form-action`.
  - Cancel and requeue ask for confirmation.
- **CLI:**
  - Run ids are encoded in URLs.
  - Non-JSON errors are reported without a stack trace.
  - `--wait` honours 429 and `Retry-After`.
  - `--limit` is validated.
- **Logger:** core fields cannot be overridden, and a redaction hook exists.
- **Masking:** either wire `maskSensitiveFields` into the API and the UI, or correct `docs/DEPLOYMENT.md`.
  **Done when:** Each item has a test. A flood of 1,000 unauthenticated requests costs a bounded number of queries. A dropped stream reconnects without duplicate timeline entries (Playwright).
  **Commit:** `fix(api): bound streams, log failures, paginate`, `fix(ui): dedupe timeline and tighten csp`

#### Day 39: Production entry points

**Goal:** Running the engine in production does not mean running `wf dev`.
**Scope:**

- `wf serve`: the API without a worker. It takes the key from the environment or an existing key, and logs structured JSON.
- Flags on `wf serve` and `wf worker`: pool size, log level and format, tracing endpoint, quotas, the history compactor schedule, and a health and metrics port for a worker.
- `migrateUp` takes an advisory lock.
- `wf worker` and `wf migrate` never start compose when `NODE_ENV=production`.
- `wf migrate down` asks for confirmation.
- `.wf/dev.json` is written with mode 0600.
- Wire `onTaskSettled` and recovery metrics in `startEngine`, so `dee_task_latency_seconds` and `dee_leases_reclaimed_total` fill.
- Wire the sticky router into `startEngine`.
- The Dockerfile's default command becomes `wf serve`. Compose gets separate `api` and `worker` services.
- Rewrite `docs/DEPLOYMENT.md` to match.
  **Done when:**
- Two `wf migrate up` processes started together both succeed.
- `wf serve` plus two `wf worker` processes complete the payment saga, and every one of the 8 metrics has a non-empty series.
- With 3 workers, the sticky hit rate in a benchmark run is above 80 percent.
- The docker CI job runs the split services and passes.
  **Commit:** `feat(cli): serve command and production flags`, `fix(core): lock migrations`

#### Day 40: Chaos on the engine runtime and v0.1.1

**Goal:** The fixes of days 32 to 39 are proven under faults, then released as a patch.
**Scope:**

- The chaos suite drives `startEngine` and real workflows, not only the recorder.
- New scenarios: a slow attempt racing a retry, two queues on one database, clock skew between workers, a pool smaller than concurrency, and a run waiting on a signal (the checker learns to tell waiting from stalled).
- A nightly CI workflow runs the suite.
- Update `docs/CHAOS_REPORT.md` and `CHANGELOG.md`.
- Tag `v0.1.1` and push the tag.
- If the session cannot push tags (see the `docs/DEFERRED.md` entry on the release tag), write the exact tag commands for `v0.1.1` into `docs/DEFERRED.md` and `STATE.md` instead of retrying.
  **Done when:** Each scenario, old and new, runs 10 seeded repetitions against the engine runtime with zero invariant violations. The nightly workflow has run once green. `v0.1.1` is either listed by `git ls-remote --tags origin` or recorded with its commit and commands for the owner.
  **Commit:** `test(chaos): drive the engine runtime`, `chore(release): v0.1.1`

---

### PHASE 9: DISTRIBUTION AND ADOPTION (Days 41-44)

#### Day 41: A built distribution

**Goal:** The packages can be installed and run outside this repository.
**Scope:**

- **Licence:** already chosen: Apache-2.0 (ADR-0041), with `LICENSE`, `NOTICE` and the `license` field in place since v0.1.0. Check that the packed packages carry `LICENSE` and `NOTICE`.
- **Build:** `tsc -b` to `dist` with declarations and `rewriteRelativeImportExtensions`, ESM only.
- **Exports:**
  - `exports` maps with a `development` condition pointing at `src`, so the `@dee/*` mapping lives in one place and the vitest aliases, the tsconfig `paths` and the resolve hook go away.
  - `migrations/*.sql` and the UI assets are included in `files`.
- **Checks:** `publint` and `@arethetypeswrong/cli` run in CI.
  **Done when:**
- `pnpm pack` of every package, installed into an empty directory outside the repository with `npm install`, runs `npx wf dev` against a Postgres and completes the hello workflow. This runs in CI in a clean `node:22` container, closing the two `docs/DEFERRED.md` entries about it.
- `publint` and `attw` report no error.
  **Commit:** `build: compile packages to dist`, `chore(ci): check the packed packages`

#### Day 42: Release pipeline

**Goal:** A tag produces a release without anyone typing commands by hand.
**Scope:**

- Changesets with one fixed version group.
- A tag-triggered workflow that runs `verify`, then:
  - publishes to npm with trusted publishing and provenance;
  - builds the image for amd64 and arm64 with SBOM and provenance and pushes it to GHCR under semver tags;
  - creates the GitHub release from the `CHANGELOG.md` section.
- The image runs from `dist`.
- Document the steps the owner must take once (npm scope, trusted publisher, GHCR visibility) in `docs/RELEASING.md`.
  **Done when:** The workflow runs green in dry-run mode on a pre-release tag: every step except the final npm publish and GHCR push executes. The steps that need the owner's accounts are listed in `docs/RELEASING.md` and in `STATE.md`.
  **Commit:** `chore(ci): tag-triggered release pipeline`

#### Day 43: Embedded mode and transactional enqueue

**Goal:** An application can start a workflow atomically with its own writes. This is the headline feature from `docs/process/REVIEW.md` section 6.
**Scope:**

- `startWorkflow(client, ...)`, `signalWorkflow(client, ...)` and `cancelWorkflow(client, ...)` take a caller's open transaction. The run row, its events and its first task commit or roll back with the application's writes.
- A SQL function `dee.start_workflow(...)` lets triggers and non-Node code enqueue.
- A `schema` option places the engine tables next to the application's.
- An example (`examples/outbox/`) shows an order insert and a workflow start in one transaction.
- `docs/EMBEDDING.md`.
  **Done when:**
- A rolled-back transaction leaves no run, event or task behind.
- A committed one runs to completion.
- The SQL function starts a run that completes.
- The engine passes its integration suite with a non-default schema.
  **Commit:** `feat(core): transactional workflow start`, `docs(examples): outbox example`

#### Day 44: Stability policy and replay testing tools

**Goal:** Users can change workflow code safely, and the project says what it will not break.
**Scope:**

- `docs/STABILITY.md`:
  - semver on 0.x;
  - the public API (package exports, `/v1`, CLI flags, the database schema and the history event format);
  - deprecation rules.
- A version field on history events, with forward-compatible reading.
- `wf history export <runId>`.
- `wf replay --module <path> <file...>`, plus a `replayHistories` test helper that replays exported histories against new code and reports non-determinism.
- A fixture suite of recorded histories from every earlier day runs in CI as a gate.
- An API report (`@microsoft/api-extractor`) catches accidental export changes.
  **Done when:**
- A workflow change that breaks determinism makes `wf replay` exit non-zero, naming the run and the event.
- A compatible change passes.
- The fixture gate fails when an event schema changes incompatibly.
  **Commit:** `feat(cli): history export and replay`, `docs: stability policy`

---

### PHASE 10: AUTHORING API (Days 45-48)

#### Day 45: Workflow updates and queries over HTTP

**Goal:** A validated, synchronous write into a running workflow that returns a result.
**Scope:**

- `defineUpdate` with a validator and a handler.
- `update_accepted` and `update_completed` events.
- `POST /v1/runs/{id}/updates/{name}` waits for the result with a timeout.
- A rejected update leaves no event.
- `GET /v1/runs/{id}/queries/{name}`.
- `wf run update` and `wf run query`.
- OpenAPI, `docs/API.md`, the UI form.
  **Done when:**
- An update that passes validation returns its result over HTTP and replays deterministically.
- A rejected update returns 400 and writes nothing.
- A query returns current state without writing an event.
- Concurrent updates are applied in a defined order.
  **Commit:** `feat(core): workflow updates`, `feat(api): update and query endpoints`

#### Day 46: Events, conditions and signal semantics

**Goal:** Waiting on the world, not only on one run id.
**Scope:**

- `ctx.waitForEvent(name, { match, timeout })` with events addressed by a correlation key.
- Events that arrive early are buffered for a configurable period.
- `POST /v1/events`.
- Event-triggered starts.
- `ctx.condition(fn, timeout)`.
- Signal deduplication ids.
- Signal-with-start.
- Continue-as-new carries unconsumed signals into the new run.
  **Done when:**
- An event sent before the run waits is delivered.
- A timeout fires on a fake clock.
- An event with a matching key starts a run.
- A duplicate signal id is applied once.
- Signal-with-start creates exactly one run under 20 concurrent calls.
- No signal is lost across continue-as-new.
  **Commit:** `feat(core): wait for events and conditions`, `feat(core): signal dedup and signal with start`

#### Day 47: Search attributes, memo and visibility queries

**Goal:** Operators can find runs by business data.
**Scope:**

- Typed search attributes set at start and updated from the workflow, with an upsert event.
- A memo.
- Indexed storage.
- A small filter grammar (`status = 'FAILED' and customerId = 'c-1' and startedAt > '...'`) parsed into parameterized SQL. No string concatenation.
- `GET /v1/runs?query=...`, `wf run list --query`, and search in the UI.
  **Done when:**
- A query over 100,000 runs answers in under 100 ms, with `EXPLAIN` evidence in `docs/BENCHMARKS.md`.
- Malformed and hostile queries are refused with a 400 naming the position.
- Attribute updates survive replay and continue-as-new.
  **Commit:** `feat(core): search attributes and memo`, `feat(api): visibility queries`

#### Day 48: Step heartbeats, step timeouts and typed definitions

**Goal:** Long steps report progress, and workflow code is checked by the compiler.
**Scope:**

- `ctx.heartbeat(details)` inside a step, with a heartbeat timeout.
- The last details are passed to the retried attempt.
- Schedule-to-close and start-to-close timeouts.
- Typed definitions: `defineWorkflow`, `defineStep`, signals, queries and updates carry input and output types, so `ctx.step(chargeCard, input)` is checked at compile time. The string form keeps working.
  **Done when:**
- A step that stops heartbeating is retried after the heartbeat timeout on a fake clock and resumes from its last details.
- A step past its schedule-to-close timeout fails with a typed error.
- A type test (`expectTypeOf`) rejects a wrong input type.
  **Commit:** `feat(core): step heartbeats and timeouts`, `feat(core): typed workflow definitions`

---

### PHASE 11: FLOW CONTROL (Days 49-52)

#### Day 49: Priorities, separate pools and namespace fairness

**Goal:** Urgent work goes first, and one tenant cannot starve the rest.
**Scope:**

- A task priority set at start and inherited by children.
- The dequeue order uses priority, through an index.
- Workflow tasks and step tasks get separate concurrency pools in a worker, so long steps do not block decisions.
- Dequeue round-robins across namespaces.
  **Done when:**
- With 10,000 low-priority tasks queued, a high-priority run completes within one poll interval of a free slot.
- With one namespace holding 10,000 tasks and another 10, the second namespace's tasks finish first.
- Long steps filling the step pool do not delay a workflow decision.
  **Commit:** `feat(core): task priorities and namespace fairness`

#### Day 50: Concurrency keys

**Goal:** Limit concurrent runs or steps per business key, such as one per customer.
**Scope:**

- `concurrency: { key, limit }` on workflows and steps, evaluated from the input.
- Enforced in the database at dequeue time.
- A sleeping or waiting run holds no slot.
- Metrics for queued-by-key.
- A UI hint on runs waiting for a slot.
  **Done when:**
- With limit 1 per key, 50 runs over 5 keys never have two running for one key, checked by the invariant checker.
- A run that sleeps frees its slot.
- A crashed worker's slot is reclaimed with its lease.
  **Commit:** `feat(core): concurrency keys`

#### Day 51: Shared rate limits, debounce and singleton

**Goal:** Protect downstream systems across all processes.
**Scope:**

- Rate limits per queue or per key (`limitPerPeriod`, `period`) enforced in Postgres.
- They replace the per-process limiter of ADR-0033 for quotas too.
- Start options:
  - `debounce` (the last start in a window wins);
  - `singleton` (refuse or queue while one is open);
  - an idempotency key with a TTL.
    **Done when:**
- Three API processes together admit no more than the limit in a window.
- 10 starts in a debounce window produce one run with the last input.
- Singleton under 20 concurrent starts yields exactly one open run.
- An expired idempotency key starts a new run.
  **Commit:** `feat(core): shared rate limits`, `feat(core): debounce and singleton starts`

#### Day 52: Pause and schedule policies

**Goal:** Operators can stop the flow without losing it.
**Scope:**

- Pause and resume for a run, a queue and a namespace. Paused work stays queued and timers still fire into a held state.
- Schedule overlap policies (`skip`, `buffer_one`, `cancel_other`, `allow_all`).
- Schedule backfill for a time range.
- Schedule pause.
- API, CLI and UI for all of it.
  **Done when:**
- A paused queue dequeues nothing and resumes with every task intact.
- Each overlap policy has a test on a fake clock.
- A backfill of 24 hours of an hourly schedule starts 24 runs exactly once, even when it runs twice.
  **Commit:** `feat(core): pause and resume`, `feat(core): schedule overlap and backfill`

---

### PHASE 12: SCALE (Days 53-56)

#### Day 53: Fewer statements per run

**Goal:** Cut the main throughput limit measured on day 28.
**Scope:**

- Fold the hot paths into single statements or SQL functions:
  - start a run;
  - complete a step: record, ack and enqueue the workflow task;
  - complete a workflow task.
- A partial unique index on pending workflow tasks per run, so a fan-out does not produce N replays.
- Batch acks and heartbeats.
- Move the heartbeat to a non-indexed lease column so it can be a HOT update.
- Tune autovacuum per table for `tasks`, `timers` and `run_stickiness`.
  **Done when:**
- Statements per 3-step run drop from about 47 to at most 15, counted by a test with a statement counter.
- Steps per second improve, shown in `docs/BENCHMARKS.md` with before and after medians of 5 runs.
- The chaos suite still shows zero violations.
  **Commit:** `perf(core): fold hot paths into single statements`, `docs: benchmark after statement reduction`

#### Day 54: Wake-ups, leader election and batched timers

**Goal:** Low latency when idle, and no duplicated background work.
**Scope:**

- LISTEN/NOTIFY on enqueue as a wake-up hint, one notification per transaction, on a dedicated connection, behind a flag. Polling stays as the fallback.
- The timer, schedule and janitor loops run on one elected process per queue, through an advisory lock, with fast takeover.
- Timers fire in batches.
- Document PgBouncer transaction mode and the session connection that LISTEN needs in `docs/DEPLOYMENT.md`.
  **Done when:**
- Idle-queue start-to-first-step latency p50 drops below 20 ms (before and after figures).
- With 3 engines, background loops run on exactly one, and a killed leader is replaced within 2 lease periods.
- 10,000 timers due at once fire exactly once.
  **Commit:** `perf(worker): notify wake-ups`, `feat(worker): leader election for background loops`

#### Day 55: Retention and cleanup

**Goal:** No table grows without bound.
**Scope:**

- Finished tasks are deleted on ack, or moved to an append-only history table. Update the invariant checker accordingly.
- Retention jobs, per namespace, for the closed run data:
  - `workflow_task_results`;
  - `step_attempts`;
  - fired timers;
  - `schedule_triggers`;
  - requeued dead letters.
- The history compactor runs on a schedule in the elected process.
- Compaction of long-running open runs past a size threshold, if `docs/process/REVIEW.md` section 2 still shows it unbounded. Otherwise record why not.
  **Done when:**
- After 10,000 completed runs and the retention period, every listed table is back to the size of the open runs, checked by a test.
- `tasks` size stays flat in a 30 minute benchmark.
- Open runs are untouched.
  **Commit:** `feat(core): retention for closed runs`, `perf(core): delete finished tasks`

#### Day 56: Partitioning, archival and read replicas

**Goal:** History scales by time, and reads leave the primary.
**Scope:**

- Native range partitioning of `run_events` (and closed-run tables as the ADR decides) by time, with a partition maintainer in the elected process.
- Retention becomes detach and drop.
- Archival exports a partition to NDJSON files before it is dropped, and `wf history import` reads them back for replay.
- An optional `DATABASE_READ_URL` serves list, history, UI and metrics reads, with read-your-writes after a start or signal.
- A migration converts an existing database with open runs.
  **Done when:**
- The migration converts a database with 100,000 runs, open and closed, and every open run completes afterwards.
- An archived run replays from its export.
- Reads go to the replica in a test with two databases.
- Benchmarks show no regression.
  **Commit:** `feat(core): partitioned history`, `feat(core): archival and read replica routing`

---

### PHASE 13: OPERATIONS AND RELEASE (Days 57-60)

#### Day 57: Admin surface and key scopes

**Goal:** Everything that is code-only today has an endpoint and a command.
**Scope:**

- An admin API and `wf namespace`, `wf keys` and `wf quota` commands.
- Keys get scopes (`read`, `operate`, `admin`), an expiry and `last_used_at`.
- Issuing a key no longer creates a namespace.
- `wf run terminate`, `wf dlq list|requeue`, and a quarantine endpoint, command and UI view.
- An audit log of admin and operator actions.
  **Done when:**
- A `read` key is refused every write, with a 403.
- An expired key gets a 401.
- Every admin action appears in the audit log with its actor.
- A quarantined task can be listed and released from the UI (Playwright).
  **Commit:** `feat(api): admin endpoints and key scopes`, `feat(cli): admin commands`

#### Day 58: Payload codec and encryption

**Goal:** Sensitive data never reaches the database in clear text.
**Scope:**

- One codec path for every payload: events, `step_results`, `tasks.payload`, and the run input and result.
- An encryption codec (AES-256-GCM through `node:crypto`) with key ids and key rotation.
- A codec endpoint that the UI and CLI call to decode, so the server can store only ciphertext.
- Search attributes stay clear text by design.
- Fix the gzip codec so it can be stored with the Postgres store.
- Masking is applied in logs and the UI.
  **Done when:**
- With encryption on, no plaintext payload appears in any table, checked by a test that scans every row.
- Rotating the key keeps old runs readable.
- The UI shows decoded payloads only through the codec endpoint.
- The gzip codec round-trips through Postgres.
  **Commit:** `feat(core): unified payload codec and encryption`

#### Day 59: Reset, fork and batch operations

**Goal:** Recovering from a bug in production is a command, not a script.
**Scope:**

- `reset` of a run to a chosen event: a new run whose history is copied up to that point, linked to the old one.
- `fork` with new code from step N.
- Batch cancel, terminate, signal, reset and requeue, driven by a visibility query (day 47).
- Batches are executed as a workflow, so they are durable, resumable and rate limited.
- API, CLI and UI.
  **Done when:**
- A run that failed on a bug is reset after a code fix and completes, with steps before the reset point not executed again.
- A batch terminate over 1,000 runs survives a worker kill midway and touches each run exactly once.
  **Commit:** `feat(core): reset and fork`, `feat(core): batch operations`

#### Day 60: v0.2.0

**Goal:** A release that a team can adopt.
**Scope:**

- Re-run the benchmarks and the chaos suite and update their documents.
- An upgrade guide from 0.1 to 0.2 that covers open runs across the migrations, proven by a test that upgrades a database of v0.1.1 with open runs.
- Update:
  - `README.md`;
  - `docs/ARCHITECTURE.md` and `docs/CONCEPTS.md`;
  - `docs/ROADMAP.md`: what was deferred, plus streamed step output, worker deployment versioning, a step-only worker SDK over HTTP, interceptors and keyed entities as the next candidates;
  - `CHANGELOG.md`.
- Release `v0.2.0` through the day 42 pipeline.
  **Done when:**
- The upgrade test passes.
- Every CI job is green on the release commit.
- The release workflow ran for `v0.2.0`.
- The README quick start works from the published artifacts, or from the packed ones if the owner has not yet enabled publishing (recorded in `STATE.md`).
  **Commit:** `docs: v0.2 documentation`, `chore(release): v0.2.0`

---

## SECTION B, CONTINUED: DAYS 61-90 (v0.3)

Days 61 to 90 are planned from `docs/process/REVIEW-0.2.md`. Read the finding a day names before starting it. This month consolidates: no feature from the v0.3 candidates in `docs/ROADMAP.md` is started. Every day that fixes a finding starts with the test that shows it, red, and `STATE.md` names that test. A finding that does not reproduce is recorded with the test that shows it, not skipped. Work still goes straight to `main` (`CLAUDE.md`); a red CI run or a red nightly chaos run is the first task of the next session, before any of that day's scope. The last day of each week is a hardening day.

### PHASE 12: LIVENESS AND THE GATE (Days 61-67)

#### Day 61: The superseded decision

**Goal:** A workflow task that loses a race never loses the event that triggered it (R1).
**Scope:**

- Reproduce R1: a signal arrives, a step attempt of the same run fails at the same moment, the decision is superseded and acked, and no pending workflow task remains.
- On `ConcurrencyError`, make sure a workflow task for the run exists before the task is acked: insert one (the merge trigger deduplicates it) or nack with no delay. Pick one and write an ADR.
- Fix the TSDoc that claims the newer writer always enqueued a task.
- Check every other writer that appends to `run_events` without enqueuing a workflow task, and list them in the ADR.
  **Done when:**
- The reproduction test was red before the fix and is green after it.
- The signal of that test is handled within one poll interval on a fake clock.
- The ADR lists every appending writer and whether it enqueues.
  **Commit:** `test(worker): a superseded decision keeps its trigger`, `fix(worker): enqueue a workflow task when a decision is superseded`

#### Day 62: Lock hierarchy

**Goal:** One written lock order, and the remaining inversion fixed (R2).
**Scope:**

- ADR: the lock order is event address, ancestor run, run by id, tasks, timers, slots. Map every function and trigger in `migrations/` and `packages/core/src` that takes more than one of these locks against it.
- The timer scheduler locks the runs of due timers before the timers, the way the janitor reclaim does since day 58.
- Closing a run cancels its pending timers in the same transaction.
- Fix any other inversion the mapping finds.
  **Done when:**
- A test that purges a closed run with a due timer while the scheduler fires it deadlocked before the fix and passes 20 times after it.
- Closed runs keep no pending timers (invariant checker rule added).
- The ADR table covers every multi-lock path.
  **Commit:** `docs: lock order adr`, `fix(core): lock runs before timers and cancel timers at close`

#### Day 63: Deadlock gate

**Goal:** A deadlock fails CI on the day it is introduced, not when the runner happens to be slow (R2, R4).
**Scope:**

- A CI job that runs the engine and chaos suites as three parallel copies against a Postgres with `log_lock_waits=on` and `deadlock_timeout=100ms`, and fails on any `deadlock detected` line in the Postgres log.
- Run it nightly and on every push that touches `migrations/`, `packages/core/src/recovery/`, `queue/`, `timers/` or `packages/worker/src/`.
- A script to run the same locally.
  **Done when:**
- The job goes red on a branch with a planted lock inversion and green on `main` (both runs recorded in `STATE.md`).
- The local script prints the deadlock lines it found.
  **Commit:** `chore(ci): deadlock gate`

#### Day 64: Waiting marker and sticky claim inside the decision

**Goal:** A run's recovery cannot be switched off by a stale column (R5), and a crashed worker's claim does not stall its runs (R11).
**Scope:**

- Write `waiting_on` and the sticky claim inside `record_workflow_task`, in the decision's transaction.
- Release the claims of a worker whose heartbeat expired.
- A slow janitor sweep over waiting runs that heals a lost enqueue.
  **Done when:**
- A crash injected between the decision commit and the old marker write leaves no stuck run.
- After `kill -9` of the only worker, a run waiting on a signal resumes within 5 s of the signal on a new worker (the README step 4 scenario as a test).
- The statement count test of the decision path does not grow.
  **Commit:** `fix(core): record the waiting marker with the decision`, `fix(worker): release the sticky claims of dead workers`

#### Day 65: Zombie attempts

**Goal:** A deploy does not run a long step twice (R6, R13 lease fencing).
**Scope:**

- On shutdown, an unsettled handler is not nacked with no delay: let its lease expire or nack with the remaining lease as delay. ADR.
- A timed-out step attempt is aborted, and its retry waits until the attempt settles or its lease expires.
- Log a zombie attempt (a handler that outlives its lease) with its task id.
- Fence `record_step_result` with the lease token, or record which attempt won.
  **Done when:**
- A step that runs for 10 s during `stop()` runs exactly once (counted side effect).
- A step that exceeds `timeoutMs` does not overlap with its retry.
- A result reported by a lost lease is rejected or recorded as the losing attempt, by test.
  **Commit:** `fix(worker): do not hand an unsettled step to another worker`, `fix(core): fence step results with the lease`

#### Day 66: The quick start as a test

**Goal:** The README quick start works as written, and CI proves it (R11).
**Scope:**

- Step 5 (`wf example all`) runs on its own queue or namespace, so it works while `wf dev` is running.
- Silence the `stripTypeScriptTypes` experimental warning in the `wf` binary.
- A CI job that follows the README quick start literally in a clean `node:22` container, steps 1 to 5, including the crash in step 4.
  **Done when:**
- The job is green, and goes red if a README command is changed to a wrong one.
- `wf example all` passes with `wf dev` running in another process.
  **Commit:** `fix(cli): run the bundled examples on their own queue`, `chore(ci): run the readme quick start`

#### Day 67: Hardening

**Goal:** Week 1 leaves `main` greener than it found it.
**Scope:**

- Chaos suite at 30 repetitions per scenario; engine benchmark re-run. Update `docs/CHAOS_REPORT.md` and `docs/BENCHMARKS.md`.
- Fix anything week 1 broke.
- Move every `STATE.md` entry older than the last five into `docs/process/STATE-ARCHIVE.md`, and say so at the top of `STATE.md`.
  **Done when:**
- CI, the deadlock gate and nightly chaos are green on three consecutive runs on `main`.
- `STATE.md` holds five entries.
  **Commit:** `docs: chaos and benchmarks after week 1`, `chore(state): archive old entries`

### PHASE 13: TESTS THAT CANNOT LIE (Days 68-74)

#### Day 68: Deterministic driving

**Goal:** No test passes only because the machine was fast (R7).
**Scope:**

- A manual `runOnce` tick for every background loop (poller, janitor, timer scheduler, partition maintenance, schedules), so tests drive them step by step.
- Replace every sleep followed by an assertion that something did not happen with a driven tick or an awaited event.
- A lint rule or a test that fails on a new fixed sleep in a test file.
  **Done when:**
- `grep` finds no fixed sleep before a negative assertion, or each remaining one is listed in `docs/DEFERRED.md` with its reason.
- The guard fails on a planted sleep.
  **Commit:** `feat(worker): drive background loops by tick in tests`, `test: replace sleeps before negative assertions`

#### Day 69: Load-proof tests

**Goal:** The suite passes on a slow runner (R7).
**Scope:**

- Give the 1,000-run tests explicit budgets sized by measured throughput, or shrink them to what they need to prove.
- A nightly job that runs `pnpm run verify` three times in parallel under a two-CPU limit.
- Fix the known flake in `examples/etl-pipeline/src/etl-pipeline.integration.test.ts` ("retries a flaky partition without reading the others again" saw `RUNNING` instead of `COMPLETED` in CI run on `d71d3da`, then passed on the next two commits).
  **Done when:**
- Three parallel copies of the engine suites pass locally, including `batch.integration.test.ts`.
- The nightly job is green twice in a row.
  **Commit:** `test(worker): size the large tests by budget`, `chore(ci): verify under load nightly`

#### Day 70: Real crashes

**Goal:** Chaos kills processes and the database for real (R7).
**Scope:**

- A chaos scenario that runs workers as child processes and kills them with SIGKILL at random points.
- A scenario that restarts Postgres under load (stop, start, workers reconnect).
- Both in the nightly chaos workflow.
  **Done when:**
- 30 repetitions of each find zero invariant violations.
- A planted bug (skipping the lease check in the ack) is caught by the SIGKILL scenario.
  **Commit:** `test(worker): chaos with sigkill and a postgres restart`

#### Day 71: Chaos over the whole model

**Goal:** Every feature that shipped on days 41 to 59 has been under faults (R7).
**Scope:**

- Chaos workloads with child workflows, continue-as-new, updates, external events and reset.
- Invariant checker rules for each: a child result reaches its parent once, an update completes once, a reset run does not repeat steps before its cut.
  **Done when:**
- 30 repetitions of each workload find zero violations.
- Each new rule fails on a planted violation.
  **Commit:** `test(worker): chaos workloads for children, updates, events and reset`

#### Day 72: Database time and the leader

**Goal:** Time decisions use one clock, and leadership is checked for real (R13).
**Scope:**

- A timer's `fireAt` and the due check use database time.
- Lease expiry is judged by database time everywhere, including the extend fallback.
- Leader liveness checks the advisory lock in `pg_locks`, with a leader gauge in the metrics.
  **Done when:**
- A test with a worker clock 10 minutes off fires a timer on time.
- A leader whose lock was taken away steps down within one interval.
  **Commit:** `fix(core): use database time for timers and leases`, `fix(worker): check the leader lock in pg_locks`

#### Day 73: One list of open edges

**Goal:** Open work is one list someone can sort.
**Scope:**

- Turn `docs/DEFERRED.md` into one table: id, area, kind (bug, edge, perf, docs), the day it came from, one line, status.
- Mark every edge this month closed as closed, with the commit.
- Add the `@experimental` freeze list of `docs/process/REVIEW-0.2.md` at the top, so nobody extends a frozen feature by accident.
  **Done when:**
- Every former entry has a row, checked by a script that counts them.
  **Commit:** `docs: deferred work as one table`

#### Day 74: Hardening

**Goal:** Week 2 leaves `main` greener than it found it.
**Scope:**

- Chaos at 30 repetitions with the new scenarios, the deadlock gate, the load job.
- Fix anything week 2 broke.
  **Done when:**
- Every CI job and nightly job is green on three consecutive runs.
  **Commit:** `docs: chaos report after week 2`

### PHASE 14: SIMPLER AND FASTER (Days 75-81)

#### Day 75: Locks out of triggers

**Goal:** Lock order is visible in the functions that take the locks (R2).
**Scope:**

- Move the pending workflow task merge out of the BEFORE trigger on `tasks` into `record_workflow_task` and the enqueue functions, in the day 62 order.
- ADR: no new trigger takes a lock on another table.
  **Done when:**
- The deadlock gate, chaos and the engine suites are green.
- The trigger is gone, and a test fails if a trigger on `tasks` locks `workflow_runs` again.
  **Commit:** `refactor(core): merge pending workflow tasks without a trigger`

#### Day 76: The engine path as the benchmark of record

**Goal:** The published numbers describe the engine people run (R8).
**Scope:**

- The benchmark of record runs the real engine path, not the recorder path.
- Fold the reads before a step into one function.
- Print statements per three-step run next to throughput.
  **Done when:**
- `docs/BENCHMARKS.md` shows the engine path numbers and the statement count, before and after the fold.
  **Commit:** `perf(core): fold the reads before a step`, `docs: engine path benchmarks`

#### Day 77: Forty statements

**Goal:** A three-step run takes 40 statements or fewer (R8).
**Scope:**

- Combine the waiting marker and sticky claim writes.
- Drop the double ack.
- Any other fold the statement log shows.
  **Done when:**
- A statement count test fails above 40 for a three-step run.
- Throughput and p95 re-measured in `docs/BENCHMARKS.md`.
  **Commit:** `perf(core): fewer statements per run`

#### Day 78: A dequeue that pays for what is used

**Goal:** An empty poll does not probe every namespace (R9).
**Scope:**

- Keep a list of namespaces with open tasks, maintained in the enqueue and ack paths.
- The dequeue polls only those lanes.
- A benchmark with 1,000 namespaces, most of them idle.
  **Done when:**
- The empty-poll cost stays flat from 10 to 1,000 namespaces, shown in `docs/BENCHMARKS.md`.
- The `EXPLAIN` tests still pass.
  **Commit:** `perf(core): poll only namespaces with open tasks`

#### Day 79: Feature-gated dequeue

**Goal:** Features nobody uses cost nothing (R9).
**Scope:**

- Build the dequeue SQL from the features a deployment has turned on (priorities, concurrency keys, stickiness, pauses).
- Remove the `rows 10` hint if the gated query does not need it, or write in an ADR why it stays.
  **Done when:**
- With every gated feature off, the dequeue plan has none of their joins (`EXPLAIN` test).
- Every flow control test passes with the features on.
  **Commit:** `perf(core): build the dequeue from the features in use`

#### Day 80: One start path

**Goal:** A run starts the same way from the API, from code and from SQL (R10).
**Scope:**

- One `startRun` core in `packages/core` that applies idempotency keys, debounce, singleton, priority and the payload codec.
- The API run service, the embedded `startWorkflow` and the `start_workflow` SQL function call it, or a thin wrapper of it.
  **Done when:**
- One table-driven test runs every start option through all three paths and gets the same result.
  **Commit:** `refactor(core): one start path`

#### Day 81: Hardening and the differential test

**Goal:** Live and replayed decisions can never disagree unnoticed (R10).
**Scope:**

- A differential test: every history fixture is decided by the live session and by replay, and the commands must match.
- Benchmarks against a Postgres in a separate container with added network latency (`tc` or a proxy).
- Fix anything week 3 broke.
  **Done when:**
- The differential test is green over every fixture and fails on a planted divergence.
- The latency numbers are in `docs/BENCHMARKS.md`.
  **Commit:** `test(core): live and replay decide the same`, `docs: benchmarks with a remote postgres`

### PHASE 15: SURFACE AND RELEASE (Days 82-90)

#### Day 82: The stable surface

**Goal:** The stability promise covers what users should depend on, nothing more (R12).
**Scope:**

- Tag every frozen feature of `docs/process/REVIEW-0.2.md` `@experimental` in TSDoc.
- Move internals such as `runDecisionLoop` and `createLiveSession` behind an `/internal` entry point.
- Update `docs/STABILITY.md` and the API reports.
  **Done when:**
- `pnpm run api:check` shows the smaller stable surface, and the count of stable declarations is in `STATE.md`.
  **Commit:** `refactor: experimental tags and an internal entry point`

#### Day 83: Smaller functions

**Goal:** No factory a reader cannot hold in their head (R12).
**Scope:**

- Split `routes.ts` by resource, and `createRunService` and `createReplayContext` into smaller units.
- Lint warns above 150 lines per function and fails above 300.
  **Done when:**
- No function is over 300 lines; lint enforces it.
  **Commit:** `refactor(api): split the routes by resource`, `refactor(core): split the replay context`

#### Day 84: A client package

**Goal:** An application starts and talks to runs with a typed handle (R11).
**Scope:**

- A client package: `client.start(definition, input)` returns a handle with `result()`, `signal()`, `query()` and `update()`, typed from the definitions.
- The examples use it.
  **Done when:**
- An integration test drives a run through every handle method against a real API.
  **Commit:** `feat(client): typed run handles`

#### Day 85: The typed style everywhere

**Goal:** The first workflow a reader copies is the typed one (R11).
**Scope:**

- `ctx.step(definition, ...)` with definitions becomes the style of every example and of `docs/CONCEPTS.md`.
  **Done when:**
- No string-named `ctx.step` is left in `examples/` or the docs, checked by a test.
  **Commit:** `docs: typed definitions in every example`

#### Day 86: The README

**Goal:** A stranger knows what this is, why to pick it and how to run it within five minutes (R11).
**Scope:**

- Rewrite the top of `README.md`: a one-paragraph pitch (Temporal-style semantics on the Postgres you already run, embeddable), a 15-line workflow, a comparison with DBOS Transact, Absurd and OpenWorkflow, when not to use it, and engineering highlights (chaos report, upgrade test, benchmarks, ADRs).
- A short `docs/process/HOW-THIS-WAS-BUILT.md`: the daily agent routine and the files it works from (`CLAUDE.md`, `STATE.md`, `docs/BACKLOG.md`, `docs/CONVENTIONS.md`), linked from the README. Those files stay where they are, because the scheduled routine reads them by path. Move the two reviews, `REVIEW.md` and `REVIEW-0.2.md`, from `docs/` into `docs/process/` and fix every link to them.
- Update `docs/OUT_OF_SCOPE.md`, which still says v0.1.
  **Done when:**
- The README quick start CI job of day 66 is still green.
- No link in the repository points at a moved file's old path (checked by a script).
  **Commit:** `docs: readme for new readers`, `docs: how this was built`

#### Day 87: Examples people search for

**Goal:** Two examples that show signals and updates where they matter today.
**Scope:**

- An LLM tool loop with a human approval signal, with a fake model so it runs without an API key.
- An Express app that starts a workflow in its own database transaction.
  **Done when:**
- Both run in the `examples` CI job.
  **Commit:** `feat(examples): an agent loop with approval`, `feat(examples): transactional start from express`

#### Day 88: The package scope

**Goal:** The packages can be published under a scope the owner controls (R3).
**Scope:**

- A script that renames every package to a given scope (package names, imports, `.changeset/config.json`, API reports, docs), with tests.
- If the owner has written the chosen scope into the "npm scope" section of `docs/RELEASING.md`, apply it. If not, land the script unapplied and write the owner action into the handoff note.
  **Done when:**
- The script renames a copy of the repository and `pnpm run verify` passes on the copy.
- If applied: `pnpm run verify`, `api:check` and `scripts/smoke-install.sh` pass with the new names.
  **Commit:** `chore(release): a scope rename script`

#### Day 89: v0.3.0 preparation

**Goal:** A release whose notes say what got safer and faster.
**Scope:**

- Changesets and `pnpm run release:version` to 0.3.0, the `0.3.0` section of `CHANGELOG.md`, `docs/UPGRADING.md` from 0.2.
- An upgrade test from a database recorded by v0.2.0 with open runs, like the day 60 test.
  **Done when:**
- The upgrade test passes.
- The release workflow's dry run is green, started by the owner with `v0.3.0-rc.1` (recorded in `STATE.md`).
  **Commit:** `test: upgrade from v0.2.0`, `chore(release): v0.3.0`

#### Day 90: Final hardening and the write-up

**Goal:** The month ends green, with a record of how it was built.
**Scope:**

- Full chaos at 30 repetitions, benchmarks, the deadlock gate, the load job.
- A draft write-up in `docs/process/` on building the engine over 90 days: the design, the bugs chaos and CI found, the numbers.
- Update `docs/ROADMAP.md` for what comes after 0.3.
  **Done when:**
- Every CI and nightly job is green on three consecutive runs.
- The write-up draft exists; the owner tags `v0.3.0` (written into the handoff note).
  **Commit:** `docs: chaos and benchmarks for v0.3.0`, `docs: the 90-day write-up`

---

## SECTION B, CONTINUED: DAYS 91-120 (v0.4)

Days 91 to 120 are planned from `docs/ROADMAP.md` and the open rows of `docs/DEFERRED.md`, written on 2027-01-01 after v0.3.0. The theme is a release people can install and operate: first a release that does not wait for npm, then the known wrong behavior, then two features. Rules of this block, on top of section A:

- Read the rows a day names before starting it, with their section in `docs/process/DEFERRED-ARCHIVE.md` where there is one. A day that fixes a `bug` row starts with the test that shows it, red, committed as `it.fails`, and `STATE.md` names that test. A row that does not reproduce is closed with the test that shows it, not skipped.
- A day that closes a row sets it to `closed` with the commit in the same session. An edge a day leaves open gets a row.
- **The npm scope has no day of its own.** When the owner has written a name into the line "Chosen scope" of `docs/RELEASING.md`, the next session applies it before its own scope: `scripts/rename-scope.mjs`, `pnpm run verify`, `pnpm run api:check` and `scripts/smoke-install.sh`, as one commit of its own. These commits do not count toward the day's 15.
- The experimental features of `docs/STABILITY.md` are not extended before day 106. Bugs in them are fixed.
- A day that changes `.github/` says so in its scope. No other day edits it.
- The owner pushes the tag `v0.4.0` on day 120, or asks a session to release.
- Days 100, 107, 114 and 120 are hardening days: every CI and nightly run since the last one is read, the chaos suite runs with 30 repetitions, and what is still open is written down. They take no new scope besides what their block names.

### PHASE 16: INSTALL IT (Days 91-93)

#### Day 91: One true list of open edges

**Goal:** Every open row in `docs/DEFERRED.md` is true today.
**Scope:**

- Check every open row against the code. Some are already known to be out of date: an engine path benchmark exists since day 76 (`E04.2`, `E37.1`), and the changelog of 0.2.0 says that issuing a key no longer creates its namespace (`E18.2`). `E05.1`, `E23.1`, `E46.2` and `E46.3` describe one missing npm release: merge them into one row.
- A column for the plan: each open `bug` row names the day of this block that takes it, or the evidence still missing. `scripts/deferred-table.mjs` fails when an open bug names neither.
- Bring `docs/ROADMAP.md` in line with the table.
  **Done when:**
- `node scripts/deferred-table.mjs` and its test fail on a planted open bug without a plan.
- Every row closed today names the commit that closed it, and `STATE.md` has the count of open bugs, edges and perf rows before and after.
  **Commit:** `test(tooling): an open bug names its plan`, `docs: the deferred table matches the code`

#### Day 92: A release that does not wait for npm

**Goal:** A tag produces a GitHub release and an image even while the packages have no scope, and the release carries packages a person can install.
**Scope:**

- This day edits `.github/workflows/release.yml`. The `plan` job reads the line "Chosen scope" of `docs/RELEASING.md`. While it names none, the publish step is skipped with a notice and the run stays green; `github-release` depends on the packed tarballs and the image, not on the publish step. Once a scope is chosen, a failed publish still fails the run.
- The GitHub release gets the nine tarballs and a `SHA256SUMS` file.
- Document one command that installs all nine tarballs together, with `overrides` like `scripts/smoke-install.sh`. Say why one alone is unsafe: its `@dee` dependencies would come from the registry, where that scope belongs to another account.
  **Done when:**
- `test/release/` covers both plans (no scope, a chosen scope), and a manual dry run of `v0.4.0-rc.1` or a later patch candidate ends green with the tarballs on its draft release.
- `scripts/smoke-install.sh` passes on tarballs downloaded from that draft, and the checksums match.
  **Commit:** `fix(release): a missing npm scope does not stop a release`, `feat(release): the release carries its packages`

#### Day 93: From the image to a finished run

**Goal:** A person with Docker and no checkout runs a workflow in five minutes.
**Scope:**

- One compose file that uses the published image by version, with the database, the migration, the API and a worker, downloadable from the release on its own.
- A worker in that image runs a workflow module mounted from the host, so a user's own workflow works without building an image.
- The README quick start offers this path first and the checkout second. The `quickstart` job covers both (this day edits `.github/workflows/quickstart.yml`).
- The owner still has to make the GHCR package public (`E46.4`): until then the job builds the image itself and `STATE.md` says so.
  **Done when:**
- The `quickstart` job starts the compose file in an empty directory, runs the mounted workflow to `COMPLETED`, kills the worker in the middle of a second run and sees it finish.
  **Commit:** `feat(docker): a compose file for the published image`, `docs: start from the image`

---

### PHASE 17: ONE CLOCK, ONE ORDER (Days 94-100)

#### Day 94: Step tasks on the database's time

**Goal:** A host with a wrong clock cannot delay a step or hold a run.
**Scope:**

- A step task's `visible_at` and `scheduledAt` come from the database (`E52.1`), and so does the expiry of a sticky claim (`E52.3`).
- Extend `database-time.integration.test.ts` with an engine whose host clock runs ten minutes fast and one that runs ten minutes slow.
  **Done when:**
- With either clock a step starts within one poll interval and its schedule-to-close timeout fires at the database's time.
- A dead worker's claim does not outlive `stickyTimeoutMs` of database time.
  **Commit:** `test(worker): a skewed host delays its own steps`, `fix(core): step tasks and sticky claims use database time`

#### Day 95: Deadlines and gauges on the database's time

**Goal:** A run times out when the database says so, and the dashboard agrees.
**Scope:**

- The run timeout and the execution deadline are computed in the start's SQL (`E52.2`), for all three start paths and for continue-as-new.
- `dee_queue_depth` and `dee_timer_lag_seconds` compare rows with database time (`E52.4`).
  **Done when:**
- A run started by an API process that is ten minutes off ends `TIMED_OUT` at the right database time, in each start path.
- A scrape by such a process reports the same depth and lag as one with a right clock.
  **Commit:** `fix(core): run deadlines are set by the database`, `fix(core): gauges compare with database time`

#### Day 96: Schedules and timer batches

**Goal:** A schedule fires once, on time, and one busy run does not hold up the timers of others.
**Scope:**

- Schedules are judged due by database time (`E16.5`).
- A timer batch keeps the timers it can fire when one of its runs gets a concurrent append (`E38.8`).
- A backfill over a range whose triggers retention purged does not start its runs again (`E39.4`): refuse the purged part with a typed error that names the oldest safe instant.
  **Done when:**
- A scheduler on a fast host fires no trigger early.
- In a batch of 100 timers with one contended run, 99 fire in the first pass and the last one in the next.
- The repeated backfill starts no run.
  **Commit:** `fix(core): schedules follow database time`, `fix(core): a contended run does not abort its timer batch`, `fix(core): a backfill refuses a purged range`

#### Day 97: The last lock inversions

**Goal:** No path known to take its locks against the order of ADR-0072.
**Scope:**

- `sendEventOnClient` locks a waiting run's parent before the run, or delivers to a held run in a later pass (`E44.1`).
- The dequeue locks the run before its slot insert for runs with a concurrency key (`E44.2`).
- A transaction that touches two runs takes them in one order, or the insert of a workflow task no longer locks (`E37.8`). Measure the statements per run before and after.
- Each path joins the pairs the deadlock gate drives.
  **Done when:**
- One test per row holds the opposite lock: it deadlocks before the fix and passes after it.
- The deadlock gate counts zero deadlocks, and `run-statements.integration.test.ts` counts no more statements than before.
  **Commit:** `test(core): an event and a child decision deadlock`, `fix(core): events lock parents first`, `fix(core): the dequeue locks a keyed run first`

#### Day 98: Cancellation in history order

**Goal:** A cancel takes effect in a replay where it arrived (`E12.1`).
**Scope:**

- The decision loop delivers `cancel_requested` at its place in the history, like every other event since day 33.
- The replay property test generates cancellation, `ctx.select`, `ctx.all`, children and patches (`E12.2`).
- Histories recorded before the change still replay. If one cannot, the new order applies only to runs that carry a version marker, and an ADR says which.
  **Done when:**
- A cancel between two commands replays to the same commands the live run recorded.
- The history gate and the fixtures of v0.1.1 and v0.2.0 pass unchanged.
  **Commit:** `test(core): a cancel replays as if it came first`, `fix(core): cancellation follows the history`, `test(core): the replay property covers the whole model`

#### Day 99: Updates of a closing run

**Goal:** Every accepted update gets an answer (`E29.2`).
**Scope:**

- A handler that still waits when its run closes or continues as new fails its update with a typed error, recorded in the transaction that closes the run. An ADR says why it is not carried over.
- The API, the client and the UI show that error.
- A call that waits for an update learns of the outcome through the wake-up channel where wake-ups are on, and by polling otherwise (`E29.3`).
  **Done when:**
- For each way a run can close, a waiting update resolves with the error, never with `accepted`.
- The `updates` chaos scenario closes some runs with updates still open and breaks no invariant.
  **Commit:** `test(core): an update of a closing run is never answered`, `fix(core): closing a run fails its open updates`

#### Day 100: Hardening

**Goal:** One week of fixes holds under load.
**Scope:** The hardening rule above. Also an upgrade test from a database recorded by v0.3.0 with open runs, a waiting update, a pending cancel and a schedule, recorded like the fixture of v0.2.0.
**Done when:**

- The chaos suite has 0 violations at 30 repetitions per scenario, and three copies of `verify` on two CPUs are green.
- The upgrade test passes on the migrations of this phase.
  **Commit:** `test: upgrade from v0.3.0`

---

### PHASE 18: FINISH WHAT IS THERE (Days 101-107)

#### Day 101: Attempts that never end

**Goal:** A hung step costs one attempt, not a worker slot and a run.
**Scope:**

- Bound the wait for a timed-out attempt that ignores its abort signal: after a configurable time the worker stops renewing the lease, the retry starts when the lease ends and the old attempt is reported as a zombie (`E47.1`).
- Check `E32.1` against the code: the worker renews the lease of a running attempt by itself. Close it with a test, or fix it.
- A heartbeat that could not be written is logged, and heartbeat writes are throttled by time (`E32.2`, `E32.3`).
  **Done when:**
- A run whose step never settles completes through its retry, on a fake clock.
- 1,000 heartbeats in a tight loop write at most one row per throttle interval.
  **Commit:** `fix(worker): a hung attempt gives its lease back`, `perf(core): heartbeat writes are throttled`

#### Day 102: Nothing is lost in silence

**Goal:** What the engine drops, it says.
**Scope:**

- The audit entry is written in the transaction of its action (`E41.2`).
- Step `details` that cannot be serialized fail with a typed error that names the field (`E17.6`).
- The timer loop writes its spans (`E59.1`).
- A client whose connection died does not go back to the pool (`E03.1`).
  **Done when:**
- A connection cut between an admin action and its audit entry leaves both or neither.
- One test per row was red before its fix.
  **Commit:** `fix(api): an action and its audit entry commit together`, `fix(core): details that do not serialize are refused`

#### Day 103: Starts and chains

**Goal:** A key means the same thing on every path.
**Scope:**

- `signalWithStart` starts a new run when the key's chain has closed (`E30.5`).
- Continue-as-new carries the singleton key (`E35.6`).
- A time in a string attribute compares as a time, or the query is refused with a message that says how to declare it (`E31.2`).
- `wf replay` and `replayHistories` decode an encrypted history when they have the key, and say so when they have not (`E42.2`).
  **Done when:**
- The start path differential test of day 80 covers a closed chain and a continued singleton.
- An exported, encrypted history replays with the key and fails with a clear message without it.
  **Commit:** `fix(core): signal with start after a closed chain`, `fix(core): a singleton key follows its chain`, `fix(cli): replay decodes encrypted histories`

#### Day 104: Slots and limits

**Goal:** Flow control admits what it says.
**Scope:**

- The dead letter and the follow-up task are written before the slot is free (`E34.4`).
- A step with a key limit and a queue limit spends neither unless both admit it (`E35.2`).
- A property test over random keys, limits and failures that checks the limit at every moment.
  **Done when:**
- No interleaving of the property test holds more slots than the limit or spends an admission without a start.
  **Commit:** `test(core): limits hold under random interleavings`, `fix(core): a dead letter keeps its slot`, `fix(core): two rate limits admit together`

#### Day 105: Failures without a cause

**Goal:** Each test failure that was never explained is explained, or leaves evidence when it returns.
**Scope:**

- The rows are `E49.3`, `E53.1`, `E58.1`, `E59.2` and `E62.1`. `E56.1` was one of them until its evidence, kept since day 75, named the cause on 2027-01-01 (ADR-0099): start with what these five have in common with it.
- A script that runs one test file in N copies on M CPUs until it fails or a time is up, and keeps the log, the server log and the open rows of the failing copy.
- Replace wall-clock assertions that can fail in the fast or the slow direction by ones that wait for a state (see `wakeup-latency.integration.test.ts`).
  **Done when:**
- Each row is closed with its cause, or has a run of at least one hour under load behind it and names the evidence the next failure will keep.
  **Commit:** `test(tooling): hunt a flaky test`, one `fix` or `test` commit per row

#### Day 106: The experimental features decided

**Goal:** Every experimental feature has an answer: stable, experimental for a named reason, or removed.
**Scope:**

- An ADR with one row per feature of `docs/STABILITY.md`: what it costs a run that does not use it (measured with `dequeueFeatures` and the statement count), its open rows, its code and migration size, and a recommendation.
- A column for the owner's decision. Where the owner has not decided, a feature stays experimental. Nothing is removed without the owner's word.
- Features recommended and accepted as stable lose their tag.
  **Done when:**
- The ADR covers every feature in the table with measured figures, and `pnpm run api:check` matches it.
- `STATE.md` asks the owner for the decisions that are missing.
  **Commit:** `docs: adr-NNNN the experimental features`, `refactor: tags follow the decision`

#### Day 107: Hardening

**Goal:** The list of known wrong behavior is empty or explained.
**Scope:** The hardening rule above. Apply the decisions of day 106 that the owner made since, each as its own commit.
**Done when:**

- No open `bug` row is left without a cause or an ADR that accepts it.
- The chaos suite has 0 violations at 30 repetitions per scenario.
  **Commit:** `docs: chaos report`, `fix` commits as needed

---

### PHASE 19: OPERATE IT (Days 108-114)

#### Day 108: Deployment versions, the model

**Goal:** A run can stay on the code it started with.
**Scope:**

- An ADR first: a worker declares a deployment version, a run is pinned to the version that first decided it or floats to the newest one, and how this lives together with `ctx.patched`, `buildId` and the version check that exists today.
- A migration for the versions of a queue (current, draining, drained) and the version of a run.
- The dequeue gives a pinned run's workflow tasks only to workers of its version. Steps run anywhere unless the definition says otherwise.
- It is `@experimental`, and off unless a worker declares a version.
  **Done when:**
- With an old and a new worker on one queue, a pinned run is decided only by the old one and a new run only by the new one, with incompatible workflow code.
- An engine that declares no version sends the same number of statements per run as before.
  **Commit:** `docs: adr-NNNN deployment versions`, `feat(core): deployment versions`, `feat(worker): pinned runs`

#### Day 109: Deployment versions, draining

**Goal:** An operator knows when an old version can be switched off.
**Scope:**

- Making a version current moves new runs to it. An old one is `draining` while it has open runs, then `drained`.
- Move a run or a batch of runs to another version on purpose. A move that would not replay is refused before it happens, with the command that differs.
- Continue-as-new may move a chain to the current version.
- A run whose version has no live worker shows as such and raises a metric, instead of waiting in silence.
  **Done when:**
- A rolling deploy in a test: start runs on v1, deploy v2, drain v1, stop v1, no run is lost and none fails its replay.
- A forced move of an incompatible run is refused and changes nothing.
  **Commit:** `feat(core): drain and move deployment versions`, `test(worker): a rolling deployment`

#### Day 110: Deployment versions, the surface

**Goal:** A deploy is done and watched without SQL.
**Scope:**

- HTTP routes and `wf deployment` commands to list versions with their open runs, set the current one and move runs. The UI shows a run's version and the versions of a queue.
- `docs/VERSIONING.md` and `docs/DEPLOYMENT.md` start from deployment versions and keep `ctx.patched` for what they cannot do.
- A chaos scenario that deploys a new version while faults run.
  **Done when:**
- The documented deploy runs as a test through the CLI.
- The scenario breaks no invariant in 30 repetitions.
  **Commit:** `feat(api): deployment versions`, `feat(cli): wf deployment`, `docs: deploying with versions`

#### Day 111: Schedules an operator can change

**Goal:** A wrong schedule is edited or deleted, not worked around.
**Scope:**

- Edit and delete a schedule over HTTP, `wf schedule` and the UI (`E36.5`). An edit that changes the cron never fires an instant twice.
- `ERRORED` schedules show their reason and can be resumed (`E16.8`).
- The run list shows which schedule started a run.
  **Done when:**
- An edit, a delete and a resume race with the schedule loop in a test, and no instant fires twice or after a delete.
  **Commit:** `feat(core): edit and delete schedules`, `feat(api): schedule routes`, `feat(ui): schedules`

#### Day 112: The live session covers the model

**Goal:** A cached workflow stays cached whatever it uses.
**Scope:**

- The live session resumes update handlers, `waitForEvent`, `condition`, search attribute changes and cancellation instead of replaying from the top (`E17.5`, `E29.4`, `E30.7`, `E31.6`).
- The live and replay differential test covers each of them.
  **Done when:**
- A run that uses each of them is decided from the cache after its first decision, counted by the engine's own totals.
- Live and replay make the same commands over the whole differential matrix.
  **Commit:** one `perf(core): the live session resumes ...` per feature, `test(core): live and replay agree on the whole model`

#### Day 113: Eight statements fewer

**Goal:** A three-step run on the engine takes at most 28 statements besides the polls, from 36.
**Scope:**

- The decision reads the run row with its history (`E57.1`).
- The transaction that records a decision also acks its task (`E57.2`), fenced by the lease.
- A CPU profile of the engine benchmark, with the three largest costs written into `docs/BENCHMARKS.md`.
  **Done when:**
- `run-statements.integration.test.ts` holds the new count.
- 10 alternating runs against v0.3.0 are in `docs/BENCHMARKS.md`, whatever they show.
- A lost lease between the decision and the ack records nothing.
  **Commit:** `perf(core): read the run with its history`, `perf(core): ack with the decision`, `docs: where a run spends its time`

#### Day 114: Hardening

**Goal:** Deploying and operating hold under load.
**Scope:** The hardening rule above. Also the load job and the deadlock gate with deployment versions on.
**Done when:**

- The chaos suite has 0 violations at 30 repetitions per scenario, and the gate counts zero deadlocks.
  **Commit:** `docs: chaos report`, `fix` commits as needed

---

### PHASE 20: STREAMS AND v0.4.0 (Days 115-120)

The owner can swap days 115 to 117 for another candidate of `docs/ROADMAP.md` by editing this block before day 115. Streamed step output is here because the agent loop example needs it most.

#### Day 115: Streamed step output, the engine

**Goal:** A step shows its output while it runs, and replay does not change.
**Scope:**

- An ADR first: a stream belongs to one attempt, it is not part of the history, and only the step's result is recorded. What a reader sees when an attempt dies and the next one starts over is decided there.
- `emit(chunk)` in the step context writes ordered chunks in batches to a table of their own, with a size limit per chunk and per attempt. Payload codecs apply to chunks.
- Retention deletes the chunks of closed runs.
  **Done when:**
- A step that emits 10,000 chunks adds no event to the history and writes at most one batch per flush interval.
- A zombie attempt cannot write into the stream of the attempt that replaced it.
  **Commit:** `docs: adr-NNNN streamed step output`, `feat(core): step output streams`

#### Day 116: Streamed step output, the surface

**Goal:** A browser follows a step live.
**Scope:**

- An SSE route that starts at a given position and goes on after a reconnect, a method on the handle of the client package, `wf run follow`, and the run page of the UI.
- The agent loop example streams the tokens of its fake model.
  **Done when:**
- A reader that is cut off at a random moment and reconnects sees every chunk of the last attempt once, in order.
- A slow reader does not slow the step down or grow the memory of the API process without bound.
  **Commit:** `feat(api): follow a step's output`, `feat(client): step output streams`, `feat(examples): the agent loop streams`

#### Day 117: The features of this month under chaos

**Goal:** What was added is tested as hard as what was there.
**Scope:**

- Chaos workloads for streamed output and for the features of days 41 to 59 that have none (`E51.3`), in the order of use: search attributes, schedules, batches, compaction (`E22.4`).
- A planted bug for each new workload shows that its checks can fail.
  **Done when:**
- Each new scenario runs 30 repetitions with 0 violations and catches its planted bug.
  **Commit:** one `test(chaos): ...` per workload

#### Day 118: The documentation from the outside

**Goal:** A person who has not read the code can install, write, deploy and debug.
**Scope:**

- Follow every document in order in a clean container, as a stranger would, and fix what does not work or is not said.
- One page for what to do when a run is stuck: how to find it, what each waiting state means and which command moves it on.
- Every shell block of the documents that can run is run by a test, like the README workflow.
  **Done when:**
- The test that runs the blocks covers `docs/EXAMPLES.md`, `docs/CLI.md` and `docs/DEPLOYMENT.md`, and lists the blocks it leaves out with a reason.
  **Commit:** `test(tooling): the documented commands run`, `docs: when a run is stuck`

#### Day 119: v0.4.0 preparation

**Goal:** A release whose notes say what to change and what got better.
**Scope:**

- Changesets and `pnpm run release:version` to 0.4.0, the `0.4.0` section of `CHANGELOG.md`, `docs/UPGRADING.md` from 0.3, the README highlights.
- The upgrade test of day 100 covers every migration up to today. Say whether 0.3 and 0.4 processes can run side by side, and prove it.
- The dry run of the release workflow for `v0.4.0-rc.1`, started by the session.
  **Done when:**
- The upgrade test passes and the dry run is green; its number is in `STATE.md`.
  **Commit:** `docs: upgrading from 0.3 to 0.4`, `chore(release): v0.4.0`

#### Day 120: Final hardening and v0.4.0

**Goal:** The month ends green and released.
**Scope:**

- The hardening rule above, benchmarks against v0.3.0, a review of the month in `docs/process/`: what was planned, what was done, what the red runs found.
- `docs/ROADMAP.md` for what comes after 0.4.
  **Done when:**
- Every CI and nightly job is green on three consecutive runs, and those of the nightly jobs come from three different nights.
- The tag command is in the handoff note, or the owner asked for the release and it is out.
  **Commit:** `docs: chaos and benchmarks for v0.4.0`, `docs: the month in review`

---

## SECTION C: SPARE TASK POOL

If the day finishes early, take from here in order, do not touch the next day's scope.

1. Measure the test coverage of the current module, write tests for the file with the lowest coverage.
2. Add a property-based test (fast-check) for an existing invariant.
3. Fill in the missing TSDoc comments on the public API.
4. Add an explanation of the mechanism you wrote today into `docs/CONCEPTS.md`.
5. Make an error message more diagnosable (context, likely cause, suggested fix).
6. Shorten the CI time (cache, parallel jobs).
7. Write today's implicit decisions into `docs/DECISIONS.md` as ADRs.

## SECTION D: HIGH-RISK DAYS

Days 5, 6, 12, 19, 21, 27, 32, 33, 34, 43, 53, 56, 62, 64, 65, 75, 80, 97, 98, 108, 109, 112 and 115 carry the highest risk of overrun. If the scope has to be split on these days, preserve the core behavior and defer the ergonomics and the extra tests to `docs/DEFERRED.md`. Never give up the determinism, crash recovery and idempotency guarantees.
