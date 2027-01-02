# Roadmap

v0.3.0 is a release about trust: the races that could stall or repeat work are fixed, a run costs about half the statements, the public surface is small enough to keep stable, and the nightly jobs look for deadlocks, load failures and broken invariants. This page lists what comes next, in the order the owner expects to take it; days 91 to 120 of `docs/BACKLOG.md` turn it into a plan. Nothing here is a promise of a date.

## First: a package people can install

`v0.3.0` is released on GitHub, and its image can be pulled from GHCR without an account. The packages are not on npm (`E46.2`): the npm job of the release failed, because the scope the packages carry belongs to another account. These steps belong to the owner (`docs/RELEASING.md`):

1. Choose an npm scope and write it into the line "Chosen scope" of `docs/RELEASING.md`. A session then renames the packages with `scripts/rename-scope.mjs`.
2. Publish each package once by hand and name `release.yml` as its trusted publisher.

Until then, day 92 makes a release that does not wait for npm and carries its packages, and day 93 starts from the published image.

## Next: close what is known to be wrong

Rows of kind `bug` in `docs/DEFERRED.md` come before new features. The column `plan` names the day of `docs/BACKLOG.md` that takes each. The ones with the widest effect:

- **Host clocks** (days 94 to 96). A step's visibility (`E52.1`), run timeouts (`E52.2`), the expiry of a sticky claim (`E52.3`) and schedules (`E16.5`) still follow the clock of a process, and so do two gauges (`E52.4`). Timers and leases already follow the database.
- **Lock order** (day 97). Sending an event (`E44.1`), the slot insert of the dequeue (`E44.2`) and a transaction that enqueues for two runs (`E37.8`) take locks against the order of ADR-0072. The deadlock gate has not caught any of them.
- **Cancellation in replay** (day 98). A cancel that arrived between two commands replays as if it came first (`E12.1`).
- **Updates of a closing run** (day 99). An update whose handler still waits when the run closes never records an outcome (`E29.2`).
- **Failures without a cause** (day 105). A few tests failed once and were never reproduced: a chaos scenario that missed a deadline under load (`E49.3`), an engine process that exited by itself (`E59.2`), a schedule test (`E58.1`), a latency assertion (`E53.1`) and a buffer count (`E62.1`). Each is read again when it returns.

## Then: candidates for v0.4

The review of v0.2.0 kept these out of days 61 to 90. They are candidates again, and each needs a user who asks for it:

- **Streamed step output.** A step that produces output while it runs (tokens of a model, rows of an export, progress lines) streams it to the API and the UI instead of returning it all at the end. The stream is not part of the history, so replay stays unchanged; only the final result is recorded.
- **Worker deployment versioning.** Workers declare a deployment version, and a run stays on the version it started on until it closes or is moved on purpose. This replaces most uses of `ctx.patched` for code that changes between deployments, and gives a safe way to drain an old version.
- **A step-only worker SDK over HTTP.** A worker in any language polls step tasks, heartbeats and reports results over the HTTP API, without a Postgres connection. Workflows stay in TypeScript; steps can be written where the code they call already lives.
- **Interceptors.** Hooks around starting a run, deciding, running a step and handling a signal or update, for logging, metrics, authorization and context propagation, without wrapping every definition by hand.
- **Keyed entities.** A long-lived workflow addressed by a business key (an account, a cart, a device) that receives signals and updates in order, continues as new on its own, and is started on first use.

## The experimental features

Priorities, concurrency keys, rate limits, debounced and singleton starts, pauses, range queries on search attributes, reset and fork, batches, payload encryption and the audit log work and are marked `@experimental`. Read replicas and archived partitions are kept as they are. After v0.3.0 each one is decided on its own: it becomes stable with its `frozen` rows closed, stays experimental, or is removed. None is extended before that decision.

## Deferred from v0.2 and v0.3

Every edge a day named and did not finish is a row in the table of `docs/DEFERRED.md`. The larger groups, besides the ones above:

- **Throughput.** A decision reads the run row in a statement of its own (`E57.1`) and a workflow task is acked after the transaction that recorded its decision (`E57.2`): eight of the 36 statements of a three-step run. `docs/BENCHMARKS.md` lists what to measure next.
- **Benchmarks on more than one machine**, with workers apart from a tuned Postgres (`E04.1`).
- **Chaos below Postgres**: an fsync stall, a full disk (`E02.1`), a power cut (`E02.2`) and packet loss between hosts (`E02.3`).
- **Examples against a real provider and warehouse** (`E06.1`), and a Jaeger check of the span tree (`E01.1`).

## Later

- Workflow SDK generators for other languages, over the HTTP API.
- A list level event stream for the UI instead of polling.
- A failed authentication throttle shared between API processes (`E19.1`).

## Not planned

Distributed consensus, a custom storage engine, gRPC, a Kubernetes operator and multi-region operation are outside the project (`docs/OUT_OF_SCOPE.md`).
