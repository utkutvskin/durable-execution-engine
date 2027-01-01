# Ninety days of building a durable execution engine

This is a draft. It tells how the engine came to be between 2026-09-20 and 2027-01-01: what it is made of, which bugs the chaos suite and CI found in it, and what the numbers say. [How this was built](HOW-THIS-WAS-BUILT.md) describes the routine behind it: a coding agent that works through one day of a backlog per session, under rules the owner set.

## What was built

A workflow is a TypeScript function whose progress survives the process that runs it. The engine needs Node 22, Postgres 16 and nothing else: no broker, no cache, no second datastore.

| Days     | What they added                                                                                                                   | Release                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 1 to 30  | Event store, replay, task queue, leases, retries, timers, signals, children, versioning, API, UI, chaos suite                     | v0.1.0                 |
| 31 to 40 | Fixes for the review of v0.1.0: replay order, one result per step, poison tasks, database time                                    | v0.1.1                 |
| 41 to 60 | Built packages, embedded mode, updates, events, flow control, partitions, retention, encryption, reset                            | v0.2.0                 |
| 61 to 90 | Fixes for the review of v0.2.0: lost decisions, lock order, lease fencing, tests that prove more, fewer statements, a smaller API | v0.3.0, not yet tagged |

| At the release | Commits | Migrations | Test files | Lines of source | Lines of tests |
| -------------- | ------: | ---------: | ---------: | --------------: | -------------: |
| v0.1.0         |     131 |         16 |        111 |          18,341 |         15,049 |
| v0.2.0         |     297 |         39 |        222 |          40,521 |         38,447 |
| v0.3.0         |     760 |         51 |        309 |          46,429 |         51,312 |

Source lines are the TypeScript files under `packages/*/src` and `apps/*/src` without the `.test.ts` files; test lines are every `.test.ts` file. The last row is the commit that closed day 89 (`679d2a5`). Commits per day rose in the third block because the commit rules changed, not because more was done per day.

## The design in five decisions

**The history is the state.** Every run is an append-only list of events with a sequence number per run. Two writers that decide at once both read up to the same number, and the unique key on `(run_id, sequence_number)` lets one of them win (ADR-0007). The row in `workflow_runs` is a fold over that list (ADR-0018), so it can be rebuilt and checked.

**A workflow is replayed, a step is recorded.** The engine runs the workflow function again from its history whenever something happened, and hands it the recorded results. That only works when the function makes the same calls in the same order, so the replay compares every command with the recorded one and refuses a difference with `NonDeterminismError`. Time, randomness and ids come from the context. Results are delivered in the order of the history (ADR-0043); the first version delivered them in the order the code asked, which replayed some workflows wrongly.

**At least once, recorded once.** A step can run twice, because a worker can die after the side effect and before the commit. Its result is stored once: a unique key per step picks the first terminal result (ADR-0044), and since day 65 only the worker that still holds the lease may report one (ADR-0075).

**The queue is a table.** Tasks are leased with `for update skip locked`, a worker extends its lease by heartbeat, and a janitor hands back what a dead worker held. The result of a step, its event and the next task are written in one transaction. This is the main thing a single database buys: there is no gap between a queue and a store for a crash to fall into.

**One lock order.** Runs are locked before tasks, and tasks before the rows below them (ADR-0072). It took 62 days to write that rule down. Until then deadlocks were fixed one pair at a time.

## The bugs, and what found them

Most of the bugs worth telling were not found by the tests written for the feature. They were found by something that ran the whole engine under stress, compared two ways of doing the same thing, or read the code with fresh eyes.

| Day | Bug                                                                                                                                     | Found by                 | Fix                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------ |
| 27  | Refreshing projections took two connections per call and stopped for good when every connection was the first one                       | chaos suite              | `12477a9`          |
| 27  | A connection that died while idle ended the whole process                                                                               | chaos suite              | `2b21b85`          |
| 33  | Replay delivered results in the order the code asked for them, not in the order they had happened                                       | review of v0.1.0         | `099ce35`          |
| 40  | A late failed attempt was written into the history of a run that had already completed                                                  | chaos suite              | `47abc00`          |
| 40  | A lost connection while recording a result counted as a failure of the step and used up its retries                                     | chaos suite              | `a704dd6`          |
| 53  | A new workflow task was merged into one that had already been decided, and 22 runs waited forever                                       | chaos suite              | same day, ADR-0063 |
| 55  | Moving finished tasks away and purging closed runs deadlocked                                                                           | full test run            | `7fd01e7`          |
| 55  | A wrong row estimate changed the plan of the dequeue after some minutes, and throughput fell from about 3,200 runs a minute to under 50 | 30 minute benchmark      | `deab770`          |
| 58  | Taking back expired leases and recording a step result deadlocked                                                                       | CI                       | `09afe0c`          |
| 61  | A signal that arrived while a failed attempt was being recorded was dropped until the next event, which could take hours                | review of v0.2.0         | `8d68720`          |
| 73  | Recording a decision and moving finished tasks away deadlocked through a foreign key                                                    | deadlock gate            | `80bcfdc`          |
| 81  | A cached workflow went on with its own version of a decision that another worker had recorded differently                               | live and replay compared | `7b8b204`          |
| 87  | A query planned while its table was empty read the whole backlog on every call                                                          | nightly load job         | `15fbb2a`          |
| 90  | An update that completed and closed its run could be answered with `accepted`, without its result                                       | nightly load job         | `87cfeda`          |

Four things stand out.

**A green test says what it checks, not what its name claims.** The review of v0.2.0 found a test called "worker killed" that stopped the worker politely, and assertions that nothing happened after a fixed sleep, which a slow machine passes without proof. Days 68 to 74 replaced them: tests drive the engine by hand, a guard refuses fixed sleeps, and the chaos suite kills processes with `SIGKILL` and restarts Postgres. Planted bugs check that the checks themselves can fail.

**Slowness is a test tool.** The load job runs three copies of the whole suite on two CPUs. Its last two red runs, on days 87 and 90, looked like tests that were too strict for a slow runner. Both were bugs in the engine. The one of day 90 needs a run to close between two statements that are normally a fraction of a millisecond apart. It had been there since day 45, and no test written for updates met it.

**Not every red run is the engine.** The harness was wrong as well: on day 71 it stopped the engines while a run was continuing as new, and on day 74 a chaos worker gave up on a task after fewer lost leases than the scenario causes. What helped was to make the failure print its evidence, such as every open task of a stuck run, before trying to explain it.

**Some failures were never explained.** The engine process that exited by itself on day 82 (`E59.2`) and a chaos scenario that missed a deadline under load (`E49.3`) did not come back when they were looked for. They are open rows in [the deferred table](../DEFERRED.md), not closed ones. A second scenario (`E56.1`) was on this list until it returned hours after day 90 closed, this time with the stuck task in its message: the engine had counted lost leases as failures (ADR-0099).

## The numbers

Everything here was measured with the benchmark, the engine and Postgres on one machine with four cores. Read the figures as the cost of the engine's own work, not as what a deployment will see.

| Three-step runs on the engine, medians of 10 runs | v0.2.0 | v0.3.0 |
| ------------------------------------------------- | -----: | -----: |
| Runs completed per second                         |   82.5 |  106.7 |
| Statements per run, without polls                 |   70.0 |   35.3 |
| End to end p95 with a full queue (ms)             |  4,297 |  3,175 |

- **Statements are only part of the cost.** Half of them went away and throughput rose by 29%. What else a run costs has not been profiled yet.
- **Distance costs more than anything in the code.** With a round trip of 2.4 ms to Postgres the engine kept two thirds of its throughput, with 10.6 ms a quarter (day 81).
- **The first benchmark flattered.** Until day 75 the published figure came from a path that records results without running workflow code. That path still completes 386 runs per second, more than three times what a deployment would get, and it did not change between v0.2.0 and v0.3.0.
- **An idle queue is cheap now.** An empty poll over 1,000 namespaces read 2,014 pages before day 78 and 13 after.
- **Chaos.** The last full run had 720 repetitions over 24 scenario runs, with 6,580 workflow runs and 0 violations of the 13 invariants. On GitHub the nightly chaos job has passed since day 74; since day 77 the load job has been red twice, both times because of an engine bug in the table above (days 87 and 90).

The methods, the ranges and the changes that did not help are in [the benchmarks](../BENCHMARKS.md) and [the chaos report](../CHAOS_REPORT.md).

## How the routine did

It worked best where the plan asked for proof. A "Done when" item that names a test or a command leaves little room for a claim, and a handoff note that says what was not proven saved the next session from trusting it.

It did worse at looking back. CI was red from day 26 to day 31 while every handoff note said green, which was true only on the session's own machine. Four deadlocks were fixed one pair at a time before anyone asked for an order. Both reviews found these at once, and the rules that came out of them (read the runs first, write the failing test first) did more than any single feature. Of the 139 runs of the `ci` workflow up to day 89, 37 ended red.

It also built more than it could finish. Days 41 to 60 added ten features that days 61 to 90 then froze as experimental, and the table of deferred edges has 193 open or frozen rows. A smaller v0.2 would have been the better plan.

And the packages are still not on npm. The scope they were named with belongs to somebody else, and the release of v0.2.0 failed on it.

## What is not proven

- No one has run the engine in production.
- The chaos suite works in front of Postgres and restarts it, but never makes a disk lie, cuts the power or loses packets between hosts (`E02.1` to `E02.3`).
- The benchmarks never left one machine (`E04.1`). A remote database was imitated with a delay.
- The release workflow has run for v0.3.0 as a dry run only.

What comes next is in [the roadmap](../ROADMAP.md).
