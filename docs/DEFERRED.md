# Deferred

Work that a day's scope named and that its session did not finish or prove, as one table that can be sorted by any column. Up to day 72 each entry was a section of prose; those sections are kept whole, numbered `E01` to `E52`, in `docs/process/DEFERRED-ARCHIVE.md`, and the rows of an entry start with its number.

- **id:** `E<entry>.<n>`. An edge found after day 72 takes the next free entry number and needs no archived section.
- **area:** `runtime`, `queue`, `timers`, `storage`, `api`, `cli`, `ui`, `embedded`, `security`, `observability`, `chaos`, `tests`, `examples` or `release`.
- **kind:** `bug` (wrong behavior), `edge` (a missing case, surface or proof), `perf` or `docs`.
- **day:** the day that named the edge.
- **status:** `open`, `frozen` for an edge of a frozen feature (see below), which is not closed by extending that feature, or `closed` with the commit that closed it. A bug in a frozen feature stays `open`.

`node scripts/deferred-table.mjs` counts the archived entries and the rows and fails when an entry has no row, and `test/tooling/deferred-table.test.ts` runs the same check in `pnpm run verify`.

## Frozen features

`docs/REVIEW-0.2.md` froze these features for days 61 to 90. An edge of one of them is `frozen` in the table: do not close it by extending the feature.

Freeze as experimental (`@experimental` in TSDoc, no new edges):

- priorities
- concurrency keys
- rate limits
- debounce and singleton starts
- pauses
- search attribute range queries
- reset and fork
- batches
- payload encryption
- audit log

Stop extending (keep the migrations, add nothing):

- read replicas
- partitioned history and archival

## Edges

| id     | area          | kind | day | edge                                                                                                                                                            | status           |
| ------ | ------------- | ---- | --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| E01.1  | observability | edge | 24  | a traced parent and child run was never checked as one span tree in Jaeger through the OTLP exporter                                                            | open             |
| E02.1  | chaos         | edge | 27  | no fault for an fsync stall or a full disk                                                                                                                      | open             |
| E02.2  | chaos         | edge | 27  | no power cut that loses unflushed writes: the restart scenario runs with `fsync` off                                                                            | open             |
| E02.3  | chaos         | edge | 27  | no packet loss between hosts                                                                                                                                    | open             |
| E02.4  | chaos         | edge | 27  | no restart of the Postgres server under load                                                                                                                    | closed `3f463a6` |
| E03.1  | storage       | bug  | 27  | a client whose connection died goes back to the pool and fails one more statement before pg drops it                                                            | open             |
| E04.1  | tests         | perf | 28  | benchmarks ran on one machine only: no workers on other hosts, no remote database, no tuned Postgres                                                            | open             |
| E04.2  | tests         | perf | 28  | the benchmark drives the recorder directly, not runs through the decision loop                                                                                  | open             |
| E05.1  | release       | edge | 41  | the packages are not published to npm                                                                                                                           | open             |
| E06.1  | examples      | edge | 29  | the payment gateway and the warehouse of the examples are in memory, not a real sandbox API and a second schema                                                 | open             |
| E06.2  | examples      | edge | 29  | nothing deploys an example as a worker process of its own                                                                                                       | open             |
| E07.1  | release       | edge | 30  | the image was never built by `docker build` nor pushed to a registry                                                                                            | closed `b9f7057` |
| E08.1  | release       | docs | 30  | no GitHub release object for `v0.1.0`                                                                                                                           | closed `67c63c9` |
| E09.1  | cli           | edge | 30  | no command lists, rotates or revokes API keys or sets quotas                                                                                                    | closed `a833a5d` |
| E10.1  | tests         | edge | 31  | four test files still poll a run with 10 or 25 ms real-time yields instead of driving the engine with `manual: true`, `Engine.poll` and `Engine.tick`           | open             |
| E11.1  | runtime       | edge | 32  | a reference to a global saved before a decision (`Date.now`, `randomUUID`, a captured `setTimeout`) reaches the real function past the sandbox                  | open             |
| E11.2  | runtime       | edge | 32  | the quiescence check misses a settled non-`ctx` promise resumed by a later decision and native callbacks without async context                                  | open             |
| E11.3  | runtime       | perf | 32  | every `ctx.now()` call adds a `time_recorded` event                                                                                                             | open             |
| E11.4  | runtime       | edge | 32  | `ctx.random()` and `ctx.uuid()` follow the order of value calls, and a code change that reorders them is not detected                                           | open             |
| E12.1  | runtime       | bug  | 33  | a cancel is read from the whole history, so a cancel that arrived between two commands replays as if it came first                                              | open             |
| E12.2  | tests         | edge | 33  | the replay property test generates no `ctx.select`, `ctx.all`, children, patches or cancellation                                                                | open             |
| E13.1  | queue         | edge | 34  | a step task row lost by other means is recreated only by the run's next workflow task; the janitor has no check for open steps without a task                   | open             |
| E13.2  | runtime       | edge | 34  | a recorder built without a `queueName` creates no step task                                                                                                     | open             |
| E14.1  | storage       | perf | 34  | read-only paths without a transaction destroy their client on any error, not only on connection errors                                                          | open             |
| E15.1  | api           | edge | 35  | no API, CLI or UI lists or releases parked tasks                                                                                                                | closed `3c5e466` |
| E15.2  | observability | edge | 35  | no metric counts parked tasks by reason                                                                                                                         | open             |
| E15.3  | queue         | bug  | 35  | a lost enqueue on a path that ends a wait is never healed for a run that carries the waiting marker                                                             | closed `7cc71a7` |
| E16.1  | api           | edge | 36  | moving a run between queues has no API, and its open tasks keep the old queue                                                                                   | open             |
| E16.2  | api           | edge | 36  | `wf` and the API serve one queue per process, so two pools need two API processes or a queue argument on the start route                                        | open             |
| E16.3  | tests         | edge | 36  | two engines on different queues are proven at component level, not as two `startEngine` instances over a long run                                               | open             |
| E16.4  | timers        | bug  | 36  | timers are judged due by the host or injected clock, so a fast host fires them early                                                                            | closed `74d94f7` |
| E16.5  | timers        | bug  | 36  | schedules are judged due by the host or injected clock, so a fast host fires a trigger early                                                                    | open             |
| E16.6  | timers        | edge | 36  | catch-up instants skipped by `latest_only` or by the window are not recorded in `schedule_triggers`                                                             | open             |
| E16.7  | runtime       | edge | 36  | a step that ignores its abort signal keeps running after its lease is lost                                                                                      | open             |
| E16.8  | api           | edge | 36  | `ERRORED` schedules have no API, CLI or UI surface                                                                                                              | open             |
| E17.1  | runtime       | edge | 37  | a workflow definition cannot declare default timeouts, and schedules cannot set them                                                                            | open             |
| E17.2  | queue         | edge | 37  | a requeued dead letter is acknowledged without running the step; there is no resume flow                                                                        | open             |
| E17.3  | runtime       | edge | 37  | `queryRun` on a compacted run rejects with `RunHistoryCompactedError`                                                                                           | open             |
| E17.4  | ui            | edge | 37  | `compensation_failed` has no row of its own in the UI timeline                                                                                                  | open             |
| E17.5  | runtime       | perf | 37  | the live session treats the cancellation event kinds as unsupported, so a cancelling run replays from the top once                                              | open             |
| E17.6  | runtime       | bug  | 37  | step `details` that do not serialize (functions, bigint, cycles) are dropped silently                                                                           | open             |
| E18.1  | security      | edge | 38  | API keys have no expiry, no `last_used_at`, no scopes and no admin endpoint                                                                                     | closed `41fa1d9` |
| E18.2  | security      | edge | 38  | issuing a key creates its namespace silently                                                                                                                    | open             |
| E18.3  | api           | edge | 38  | the failed authentication throttle counts per socket address and has no trusted proxy setting                                                                   | open             |
| E18.4  | api           | edge | 38  | no bundled process sets metrics caching or a metrics token                                                                                                      | open             |
| E18.5  | api           | perf | 38  | a run stream sends each history slice whole, with no page limit                                                                                                 | open             |
| E18.6  | observability | perf | 38  | `/metrics` runs its aggregates on every uncached scrape                                                                                                         | open             |
| E18.7  | security      | edge | 38  | `maskSensitiveFields` is not wired into the API or the UI                                                                                                       | open             |
| E18.8  | ui            | edge | 38  | the cancel and requeue confirmations use the browser `confirm` dialog                                                                                           | open             |
| E18.9  | cli           | bug  | 38  | `wf worker` can spawn `docker compose` in production                                                                                                            | closed `497589b` |
| E18.10 | storage       | bug  | 38  | `migrateUp` takes no lock                                                                                                                                       | closed `e4d1ed6` |
| E19.1  | observability | edge | 39  | task latency, reclaimed leases, the throttle and the rate limit live in each process's memory, so a fleet needs every process scraped and summed                | open             |
| E20.1  | queue         | perf | 39  | the sticky claim is refreshed by a statement of its own after every decision                                                                                    | closed `bb40841` |
| E20.2  | queue         | edge | 39  | a worker whose cache evicted a run keeps its claim until the claim expires                                                                                      | open             |
| E20.3  | queue         | bug  | 39  | the claims of a dead worker hold back every other worker until they expire                                                                                      | closed `f2cc1d5` |
| E20.4  | tests         | perf | 39  | the claim write is not measured against the replay it saves                                                                                                     | open             |
| E21.1  | release       | docs | 40  | the `v0.1.1` tag is not on `origin`                                                                                                                             | closed `b26e5d9` |
| E22.1  | chaos         | edge | 40  | no process is killed at an arbitrary instruction                                                                                                                | closed `009ba7b` |
| E22.2  | chaos         | edge | 40  | child workflows are not under chaos                                                                                                                             | closed `f202f23` |
| E22.3  | chaos         | edge | 40  | continue-as-new is not under chaos                                                                                                                              | closed `5677cd1` |
| E22.4  | chaos         | edge | 40  | compaction is not under chaos                                                                                                                                   | open             |
| E22.5  | chaos         | edge | 40  | a run with the waiting marker is never reported as stalled, so a signal that never arrives looks like a late one                                                | open             |
| E23.1  | release       | edge | 42  | `npm publish --provenance` under trusted publishing has never run                                                                                               | open             |
| E23.2  | release       | edge | 42  | the GHCR push and the arm64 build under QEMU have never run                                                                                                     | closed `b9f7057` |
| E24.1  | timers        | perf | 42  | a long-paused schedule is caught up by stepping through every missed cron time                                                                                  | open             |
| E25.1  | embedded      | edge | 43  | the embedded functions take a `pg` `PoolClient` only, with no adapter for `pg.Client` or another driver                                                         | open             |
| E25.2  | cli           | edge | 43  | no `--schema` flag or `WF_SCHEMA` variable on `wf worker`, `wf serve` and `wf migrate`                                                                          | open             |
| E25.3  | embedded      | edge | 43  | the SQL function `start_workflow` cannot set timeouts and always writes plain JSON                                                                              | open             |
| E25.4  | embedded      | edge | 43  | no SQL counterpart for signal and cancel                                                                                                                        | open             |
| E26.1  | api           | docs | 44  | public signatures name types that are not exported (`ae-forgotten-export`)                                                                                      | open             |
| E27.1  | api           | edge | 44  | the OpenAPI document is not compared with a committed copy in CI                                                                                                | open             |
| E28.1  | cli           | edge | 44  | `wf history export` needs a running API and a key                                                                                                               | open             |
| E28.2  | cli           | edge | 44  | a compacted run cannot be exported                                                                                                                              | open             |
| E29.1  | runtime       | edge | 45  | the update validator runs once on the API side, not again inside the workflow                                                                                   | open             |
| E29.2  | runtime       | bug  | 45  | an update whose handler still waits when the run closes or continues as new never records `update_completed`                                                    | open             |
| E29.3  | api           | perf | 45  | the wait for an update's outcome polls the history every 50 ms instead of `LISTEN`/`NOTIFY`                                                                     | open             |
| E29.4  | runtime       | perf | 45  | the live session does not resume update handlers, so such a workflow replays in full on every decision                                                          | open             |
| E30.1  | storage       | edge | 46  | buffered events and the waits of closed runs are never deleted                                                                                                  | open             |
| E30.2  | api           | edge | 46  | event triggers cannot be removed or paused                                                                                                                      | open             |
| E30.3  | cli           | edge | 46  | no CLI command for events, triggers or signal-with-start                                                                                                        | open             |
| E30.4  | embedded      | edge | 46  | `signalWithStart` has no embedded form                                                                                                                          | open             |
| E30.5  | api           | bug  | 46  | `signalWithStart` answers `RunNotOpenError` for a key whose chain closed instead of starting a new run                                                          | open             |
| E30.6  | runtime       | edge | 46  | `ctx.condition` cannot be a branch of `ctx.select`                                                                                                              | open             |
| E30.7  | runtime       | perf | 46  | the live session falls back to a full replay for `waitForEvent` and `condition`                                                                                 | open             |
| E30.8  | runtime       | edge | 46  | events of the same name and key are ordered by `received_at`, not by a sender sequence                                                                          | open             |
| E31.1  | storage       | perf | 47  | an ordering on a search attribute is evaluated row by row while an index is walked                                                                              | frozen           |
| E31.2  | api           | bug  | 47  | a time held in a string attribute compares as text                                                                                                              | open             |
| E31.3  | runtime       | edge | 47  | a workflow cannot change its memo                                                                                                                               | open             |
| E31.4  | cli           | edge | 47  | `wf run start` and `start_workflow` take no search attributes or memo                                                                                           | open             |
| E31.5  | api           | edge | 47  | the visibility grammar has no `in`, `is null`, `like` or ordering clause                                                                                        | frozen           |
| E31.6  | runtime       | perf | 47  | the live session falls back to a full replay for a workflow that upserts                                                                                        | open             |
| E32.1  | queue         | bug  | 48  | a heartbeat does not renew the task's lease                                                                                                                     | open             |
| E32.2  | storage       | perf | 48  | heartbeats are coalesced but not throttled by time                                                                                                              | open             |
| E32.3  | observability | edge | 48  | a heartbeat write that fails is dropped without a log line                                                                                                      | open             |
| E32.4  | queue         | edge | 48  | the heartbeat timeout is enforced by the worker running the attempt, so a dead worker is noticed only by lease expiry                                           | open             |
| E32.5  | queue         | edge | 48  | a task enqueued before day 48 has no `scheduledAt` and no schedule-to-close deadline                                                                            | open             |
| E32.6  | ui            | edge | 48  | the history and the UI do not show heartbeats                                                                                                                   | open             |
| E32.7  | api           | edge | 48  | the client functions take names and `unknown` payloads, and there is no `defineEvent`                                                                           | open             |
| E33.1  | queue         | edge | 49  | a run's priority cannot change while it runs                                                                                                                    | frozen           |
| E33.2  | runtime       | edge | 49  | a child always inherits its parent's priority                                                                                                                   | frozen           |
| E33.3  | cli           | edge | 49  | no `--priority` flag, and `start_workflow` takes none                                                                                                           | frozen           |
| E33.4  | ui            | edge | 49  | the run list and the run page do not show the priority                                                                                                          | frozen           |
| E33.5  | queue         | edge | 49  | priority is strict, with no aging, so urgent work can starve the rest                                                                                           | frozen           |
| E33.6  | queue         | perf | 49  | fairness does not weigh namespaces, and an empty poll probes every namespace                                                                                    | frozen           |
| E34.1  | queue         | perf | 50  | a keyed run's first task is leased once without a slot only to record its key                                                                                   | frozen           |
| E34.2  | queue         | edge | 50  | a key function that throws fails the task like any handler error                                                                                                | frozen           |
| E34.3  | queue         | edge | 50  | a run slot follows open tasks, not leases                                                                                                                       | frozen           |
| E34.4  | queue         | bug  | 50  | a dead-lettered step acks its task before the follow-up workflow task is written, so another run of the key can take the slot meanwhile                         | open             |
| E34.5  | queue         | edge | 50  | two definitions sharing a key text with different limits get different answers                                                                                  | frozen           |
| E34.6  | queue         | perf | 50  | a dequeue scans past blocked keyed tasks, and a batch holding several tasks of a full key leases fewer than `limit`                                             | frozen           |
| E34.7  | storage       | edge | 50  | `concurrency_slot_history` is never pruned                                                                                                                      | frozen           |
| E34.8  | ui            | edge | 50  | the concurrency hint does not refresh and is not in the run list                                                                                                | frozen           |
| E35.1  | queue         | perf | 51  | a step task refused by a rate limit is leased once to learn that                                                                                                | frozen           |
| E35.2  | queue         | bug  | 51  | a step with a key limit and the queue limit spends the key's admission even when the queue limit refuses it                                                     | open             |
| E35.3  | queue         | edge | 51  | a rate limited task holds its run's concurrency slot while it waits                                                                                             | frozen           |
| E35.4  | queue         | edge | 51  | the limiter trusts the callers' clocks                                                                                                                          | frozen           |
| E35.5  | api           | edge | 51  | debounce and singleton are API options only, not on the other start paths                                                                                       | frozen           |
| E35.6  | runtime       | bug  | 51  | continue-as-new does not carry the singleton key                                                                                                                | open             |
| E35.7  | timers        | edge | 51  | a pending start fires only while a schedule loop runs, and no endpoint lists or cancels pending starts                                                          | frozen           |
| E35.8  | storage       | edge | 51  | an expired idempotency key is freed by the next start with that key, not by a sweep                                                                             | open             |
| E36.1  | queue         | edge | 52  | a pause stops the dequeue only, and a paused run keeps its concurrency slot                                                                                     | frozen           |
| E36.2  | api           | edge | 52  | no operator pause of a queue across every namespace                                                                                                             | frozen           |
| E36.3  | observability | edge | 52  | pauses are not in the history and have no metric                                                                                                                | frozen           |
| E36.4  | ui            | edge | 52  | the UI cannot pause a named queue                                                                                                                               | frozen           |
| E36.5  | timers        | edge | 52  | a schedule cannot be edited or deleted, the UI cannot create one, and the run list does not show which schedule started a run                                   | open             |
| E36.6  | timers        | edge | 52  | `cancel_other` waits forever on a workflow that ignores its cancellation                                                                                        | open             |
| E36.7  | timers        | edge | 52  | a backfill handles its triggers one transaction each and is capped at 1000 triggers                                                                             | open             |
| E36.8  | queue         | perf | 52  | the dequeue plan sits just under `jit_above_cost`, and `jit = off` is not set for the engine's pool                                                             | open             |
| E37.1  | tests         | docs | 53  | a three-step run on the engine costs 86 statements against the 15 of the benchmark path                                                                         | open             |
| E37.2  | queue         | perf | 53  | a step reads four things before it runs instead of one `prepare_step` call                                                                                      | open             |
| E37.3  | queue         | perf | 53  | the waiting marker and the sticky claim are written by statements of their own after a decision                                                                 | closed `bb40841` |
| E37.4  | queue         | perf | 53  | the step task heal runs in its own transaction even when the recorder enqueued every step                                                                       | open             |
| E37.5  | queue         | perf | 53  | the worker acks a step task the step processor already acked                                                                                                    | open             |
| E37.6  | runtime       | perf | 53  | the side effects of children, timers, event waits, search attributes and continue-as-new run from TypeScript inside the decision's transaction                  | open             |
| E37.7  | queue         | edge | 53  | a merged workflow task keeps the payload, and so the `reason`, of the first                                                                                     | open             |
| E37.8  | storage       | bug  | 53  | every workflow task insert locks its run's row and can deadlock with a transaction that locks two runs in the opposite order                                    | open             |
| E37.9  | queue         | perf | 53  | the lease batcher groups by event loop turn, so tasks a few milliseconds apart ack one by one                                                                   | open             |
| E38.1  | cli           | edge | 54  | `wf serve` and `wf worker` have no flag for wake-ups                                                                                                            | open             |
| E38.2  | queue         | edge | 54  | only an insert into `tasks` notifies; a nack with a delay, a reclaim or a released task waits for a poll                                                        | open             |
| E38.3  | queue         | perf | 54  | all listeners of a database share one channel and filter by schema and queue in the process                                                                     | open             |
| E38.4  | queue         | bug  | 54  | the leader's liveness check is `select 1`, which proves the session, not that the lock is still held                                                            | closed `30c3590` |
| E38.5  | queue         | edge | 54  | a leader that is alive but stalled keeps the lock                                                                                                               | open             |
| E38.6  | observability | edge | 54  | no metric for leadership                                                                                                                                        | closed `a6eb380` |
| E38.7  | observability | edge | 54  | the ops server's `/ready` does not say which engine leads                                                                                                       | open             |
| E38.8  | timers        | bug  | 54  | a batch of timers aborts as a whole when one of its runs gets a concurrent append                                                                               | open             |
| E39.1  | api           | edge | 55  | a namespace's retention can only be set from code                                                                                                               | open             |
| E39.2  | observability | edge | 55  | the retention sweep exports no metric and writes no log line                                                                                                    | open             |
| E39.3  | storage       | edge | 55  | step results, snapshots, stickiness, heartbeats and run rows are never purged                                                                                   | open             |
| E39.4  | timers        | bug  | 55  | a backfill over a purged range starts its runs again                                                                                                            | open             |
| E39.5  | storage       | edge | 55  | finished tasks move out of `tasks` only while an elected engine runs its loops                                                                                  | open             |
| E40.1  | storage       | edge | 56  | partitions are one UTC day, seven ahead, with no API, `wf` command or UI to list, inspect or drop them                                                          | frozen           |
| E40.2  | storage       | edge | 56  | the archive goes to a local directory only                                                                                                                      | frozen           |
| E40.3  | cli           | edge | 56  | `wf history import` does not load an archive back into the database                                                                                             | frozen           |
| E40.4  | storage       | edge | 56  | one run that is never purged keeps its day's partition forever                                                                                                  | frozen           |
| E40.5  | api           | edge | 56  | read-your-writes on a replica holds within one API process only, and the UI and CLI pass no consistency token                                                   | frozen           |
| E40.6  | observability | edge | 56  | the replica is not checked by `/ready`, and its lag is not exported                                                                                             | frozen           |
| E40.7  | storage       | perf | 56  | ad hoc reads of `run_events` outside the hot path plan over every partition                                                                                     | frozen           |
| E41.1  | security      | edge | 57  | no admin key scoped to one namespace, and no scope between `operate` and `admin`                                                                                | open             |
| E41.2  | security      | bug  | 57  | the audit entry is written after the action in its own statement, so a crash between the two loses it                                                           | open             |
| E41.3  | security      | edge | 57  | the audit log has no retention and no metrics                                                                                                                   | frozen           |
| E41.4  | security      | edge | 57  | starts, signals, updates and events are not audited                                                                                                             | frozen           |
| E41.5  | ui            | edge | 57  | the UI has no pages for namespaces, keys, quotas or the audit log, and shows buttons a `read` key may not use                                                   | open             |
| E41.6  | security      | edge | 57  | a key cannot be rotated in place or have its scope or expiry changed                                                                                            | open             |
| E41.7  | api           | edge | 57  | a namespace cannot be renamed or deleted, and retention and partitions have no admin route                                                                      | open             |
| E42.1  | embedded      | edge | 58  | `start_workflow` and the embedded functions store their payload unencoded, with no codec option                                                                 | frozen           |
| E42.2  | cli           | bug  | 58  | `wf replay` and `replayHistories` do not decode an encrypted history                                                                                            | open             |
| E42.3  | cli           | edge | 58  | `wf dev` does not read `WF_ENCRYPTION_KEYS`                                                                                                                     | frozen           |
| E42.4  | security      | edge | 58  | error messages and details, the memo and search attributes stay in clear text                                                                                   | frozen           |
| E42.5  | security      | edge | 58  | no re-encryption under a new key and no report of the key ids still in use                                                                                      | frozen           |
| E42.6  | security      | edge | 58  | the codec endpoint runs in the API process, with no separate codec server                                                                                       | frozen           |
| E43.1  | runtime       | edge | 59  | a reset cannot cut through a timer, a child, an event wait without a timeout or an unfinished update                                                            | frozen           |
| E43.2  | runtime       | edge | 59  | a reset of a child run makes a top-level run, and the parent is not told                                                                                        | frozen           |
| E43.3  | ui            | edge | 59  | the run page, `describeRun` and the run list do not show the reset link                                                                                         | frozen           |
| E43.4  | runtime       | edge | 59  | a batch reset cuts every run at the same step, with no per-run event cut                                                                                        | frozen           |
| E43.5  | queue         | edge | 59  | a requeue batch requeues dead letters whose run already failed                                                                                                  | frozen           |
| E43.6  | api           | edge | 59  | a batch cannot be paused or cancelled by a route of its own                                                                                                     | frozen           |
| E43.7  | storage       | edge | 59  | batches and their targets are not covered by retention                                                                                                          | frozen           |
| E43.8  | ui            | edge | 59  | the reset form cuts at an event only, and the batches page cannot show a batch's targets                                                                        | frozen           |
| E44.1  | storage       | bug  | 62  | `sendEventOnClient` locks waiting runs in id order, child before parent, the reverse of a child's decision                                                      | open             |
| E44.2  | queue         | bug  | 62  | `TaskQueue.dequeue` locks a workflow task and then takes `for key share` on its run through the slot insert                                                     | open             |
| E45.1  | storage       | perf | 63  | the merge trigger's cached plan scans a fresh `tasks` table once per inserted row                                                                               | open             |
| E46.1  | release       | edge | 60  | the `v0.2.0` tag and its release run                                                                                                                            | closed `b9f7057` |
| E46.2  | release       | edge | 60  | the packages need a scope the owner controls and a `0.2.1` release through the pipeline                                                                         | open             |
| E46.3  | release       | edge | 60  | each renamed package needs one publish by hand and `release.yml` as its trusted publisher                                                                       | open             |
| E46.4  | release       | edge | 60  | the GHCR package is not public and not linked to the repository                                                                                                 | open             |
| E47.1  | queue         | edge | 65  | nothing bounds the wait for a timed-out step attempt that never settles                                                                                         | open             |
| E48.1  | tests         | edge | 68  | `packages/api/src/hardening.test.ts` keeps one 20 ms sleep in its stub metrics render                                                                           | open             |
| E49.1  | tests         | edge | 69  | the large tests other than the batch and crash tests keep a fixed timeout, not a measured budget                                                                | open             |
| E49.2  | tests         | edge | 69  | the load job's report does not say how close a passing test came to its timeout                                                                                 | open             |
| E49.3  | chaos         | bug  | 69  | `network-latency` on the engine runtime missed its settle deadline under three parallel copies (seed 106000)                                                    | open             |
| E50.1  | chaos         | edge | 70  | the recorder runtime's processes are killed only at the checkpoints of the sample flow, not by SIGKILL                                                          | open             |
| E50.2  | chaos         | edge | 70  | the restart scenario needs the Postgres server binaries and has no Docker fallback                                                                              | open             |
| E50.3  | chaos         | docs | 70  | `docs/CHAOS_REPORT.md` was not regenerated from a nightly run                                                                                                   | open             |
| E51.1  | chaos         | edge | 71  | the model workloads inject proxy faults only, no process kills or Postgres restarts                                                                             | open             |
| E51.2  | chaos         | edge | 71  | a reset whose answer is lost is not exercised                                                                                                                   | open             |
| E51.3  | chaos         | edge | 71  | the features of days 41 to 59 have no chaos workload of their own                                                                                               | open             |
| E51.4  | chaos         | edge | 71  | the checker rules that need a full history skip a run with a snapshot                                                                                           | open             |
| E52.1  | queue         | bug  | 72  | a step task's visibility and `scheduledAt` come from the deciding host's clock                                                                                  | open             |
| E52.2  | runtime       | bug  | 72  | a run's timeout and execution deadline come from the API process's clock                                                                                        | open             |
| E52.3  | queue         | bug  | 72  | a sticky claim's expiry comes from the deciding host's clock                                                                                                    | open             |
| E52.4  | observability | bug  | 72  | `dee_queue_depth` and `dee_timer_lag_seconds` compare rows with the scraping process's clock                                                                    | open             |
| E53.1  | tests         | bug  | 69  | flow-control "completes a high-priority run within one poll interval of a free slot", a wall-clock latency assertion, failed once in a deadlock gate copy on CI | open             |

## Fixed sleeps that stay in tests (day 68)

This list is read by `scripts/fixed-sleeps-lib.mjs`, so it stays apart from the table; its edge is row `E48.1`.

`test/tooling/fixed-sleeps.test.ts` fails on a fixed sleep in a test file: a `setTimeout` that resolves a `new Promise`, or a call imported from `node:timers/promises`, outside a polling loop. A polling loop is one that can end on a condition (its body breaks, returns or throws, or its condition is more than a counter against a bound); its sleep only paces the poll. Every fixed sleep that stays is listed below with its count, and the test also fails when a file has fewer than listed. No sleep before a negative assertion remains: the ones in `retention.integration.test.ts`, `rate-limits.integration.test.ts`, `engine.integration.test.ts` and `migrator-lock.test.ts` were replaced on day 68 by an engine tick or an awaited state.

- `packages/api/src/hardening.test.ts` (1): the stub metrics render takes 20 ms so that ten concurrent scrapes overlap one render. It precedes a positive assertion (one render), so a slow machine makes the test fail, not pass without proof. To close this: a render gated on a promise the test releases once the server has accepted all ten requests, which needs a hook in the API server that counts waiting scrapes.

The polling loops of day 31 (row `E10.1`) remain: they wait on a condition with a real-time pace. To close them: drive those tests with `manual: true`, `Engine.poll` and `Engine.tick` and delete the polls.
