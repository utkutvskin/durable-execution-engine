# Durable Execution Engine

A durable execution engine: workflows and steps that survive process crashes, written in
TypeScript on top of PostgreSQL. Every decision a workflow makes is an event in an append-only log; when a worker dies, another one replays the log and carries on exactly where the first stopped.

What you get in v0.2.0: steps with retries, a dead letter queue, heartbeats and start-to-close, schedule-to-close and heartbeat timeouts, typed step, workflow, signal and query definitions, durable timers and cron schedules, signals with deduplication ids and signal-with-start, queries, validated updates that return a result, events addressed by a correlation key with buffering and triggers, conditions, search attributes with a memo and visibility queries, run priorities with separate decision and step pools and fair turns across namespaces, concurrency keys that limit runs or steps per business key, rate limits shared by every process through Postgres, debounced and singleton starts and idempotency keys with a TTL, pause and resume for a run, a queue or a namespace, schedule overlap policies with cancel-other and repeatable backfills, cancellation with compensation, child workflows, continue-as-new, workflow versioning, retention, a partitioned and archivable history and read replicas, payload encryption with key rotation, reset, fork and batch operations, an HTTP API with scoped keys, namespaces, quotas and an audit log, a run explorer web ui, metrics, tracing and a command line. Read `docs/CONCEPTS.md` for the ideas and `docs/ARCHITECTURE.md` for the moving parts. Coming from 0.1? Read `docs/UPGRADING.md` first.

## Stack

- TypeScript (strict)
- Node 22
- PostgreSQL 16
- pnpm workspaces
- Vitest
- Docker Compose

## Packages

| Path              | Purpose                                      |
| ----------------- | -------------------------------------------- |
| `packages/core`   | event store, replay engine, workflow dsl     |
| `packages/worker` | poll loop, lease renewal, crash recovery     |
| `packages/api`    | rest endpoints, scoped keys, quotas, audit   |
| `packages/client` | typed run handles over the HTTP API          |
| `packages/cli`    | the `wf` command line (`wf dev`, `wf serve`) |
| `apps/ui`         | run explorer web ui                          |
| `examples`        | hello, a payment saga and an etl pipeline    |

## Quick start

You need Node 22.18 or newer, pnpm 10 and a PostgreSQL 16 that you can reach: either Docker, or a database of your own (set `DATABASE_URL`, default `postgres://dee:dee@localhost:5432/dee`). The steps below take about five minutes.

**1. Get the code and the dependencies**

```sh
git clone https://github.com/utkutvskin/durable-execution-engine.git
cd durable-execution-engine
pnpm install
```

Outside a checkout, install the published packages once the owner has enabled publishing (`npm install @dee/cli @dee/example-hello`, then `npx wf dev --module node_modules/@dee/example-hello/dist/index.js`), or build and pack them yourself (`pnpm run build && node scripts/pack-packages.mjs .packed`) and install the tarballs into an empty directory with `npm install`. `scripts/smoke-install.sh` does the second and runs the hello workflow, and CI runs it in a clean `node:22` container.

**2. Start the environment** (terminal one)

```sh
npx wf dev --module examples/hello/src/index.ts --example payment-saga
```

`wf dev` starts the compose Postgres when the database does not answer, applies the migrations, and starts the API, the web ui and a worker in one process. It prints an API key and saves the address and the key to `.wf/dev.json`. The workflow in `examples/hello/src/index.ts` is a step followed by a one second durable timer; `--example payment-saga` loads the payment saga for step 4.

**3. Run a workflow** (terminal two, same directory)

```sh
npx wf run start hello --input '{"name":"ada"}' --wait
```

The command waits for the run and prints it: status `COMPLETED` and the result `{"greeting":"hello, ada"}`. Look at what happened with `npx wf run describe <runId> --history`, or open `http://127.0.0.1:8080/ui/` and sign in with the printed key.

**4. Watch it survive a crash**

Start the payment saga, stop the process with `Ctrl-C` while it waits for an approval, start the same `npx wf dev ...` command again and send the signal. The run carries on from its history:

```sh
npx wf run start payment-saga --input '{"orderId":"o-1","customerId":"c-1","amountCents":250000}'
npx wf run signal <runId> approval --payload '{"approved":true}'
npx wf run describe <runId>
```

**5. Run both bundled examples end to end**

```sh
npx wf example all
```

It runs each example on a namespace and a queue of its own, so it works while the `wf dev` of step 2 is still running.

### With Docker

The image runs the same `wf` command. It needs a database:

```sh
docker compose up -d --wait postgres
docker compose --profile engine up -d --build --wait api worker
```

That runs a one-shot `migrate`, the API (`wf serve`) and a worker as separate services; `docker compose --profile engine up -d --scale worker=3 worker` adds workers. Or build and run it by hand with `docker build -t dee .` and `docker run -p 8080:8080 -e DATABASE_URL=... dee` (the default command is `serve`). See `docs/DEPLOYMENT.md`.

### Your own workflow

A module exports `workflows` and `steps`. Copy `examples/hello/src/index.ts`, change it and start it with `npx wf dev --module path/to/your-module.ts`. Workflow code must be deterministic; `docs/CONCEPTS.md` explains what that allows and what it forbids.

### Inside your application's transaction

`startWorkflow(client, ...)`, `signalWorkflow(client, ...)` and `cancelWorkflow(client, ...)` from `@dee/core` write on a transaction you already have open, so a run starts exactly when your own rows commit. A SQL function, `start_workflow(...)`, does the same from a trigger or from code that is not Node. `docs/EMBEDDING.md` explains both and `examples/outbox/` shows an order insert and its workflow start in one transaction.

## Database

Schema changes live as SQL migration pairs under `packages/core/migrations`,
applied by the runner in `packages/core/src/db/migrator.ts`:

```sh
pnpm run migrate:up    # applies every pending migration
pnpm run migrate:down  # reverts the most recently applied migration
```

Both read `DATABASE_URL`, falling back to the same defaults as
`docker-compose.yml` (`postgres://dee:dee@localhost:5432/dee`) when it is
unset. Integration tests do not need a migrated database ahead of time:
each test file opens its own throwaway Postgres schema and migrates it
directly (`packages/core/src/db/test-harness.ts`), so `pnpm run verify`
only needs a reachable Postgres 16, not a pre-migrated one.

## Documentation

Start here:

- `docs/CONCEPTS.md` — determinism, replay, idempotency, retries, timers, signals, versioning.
- `docs/ARCHITECTURE.md` — the packages, the data model, the life of a run, with diagrams.
- `docs/DEPLOYMENT.md` — running it in production: the image, the database, scaling, upgrades, backups.
- `docs/UPGRADING.md` — upgrading from 0.1 to 0.2 with open runs, and the test that proves it.
- `docs/RELEASING.md` — how a tag becomes a release, and the one-time steps for npm and GHCR.
- `docs/API.md` — the HTTP API reference, authentication, idempotent start, quotas and the OpenAPI document (`/openapi.json`).
- `docs/CLIENT.md` — starting runs and talking to them from a TypeScript program with typed handles.
- `docs/CLI.md` — the `wf` command line.
- `docs/STABILITY.md` — what the project promises not to break, the event format version, deprecation, and how to replay exported histories against new workflow code.
- `docs/EXAMPLES.md` — the payment saga, the etl pipeline and the outbox.
- `docs/EMBEDDING.md` — starting, signalling and cancelling a workflow in your own transaction, the `start_workflow` SQL function and the engine schema.
- `CHANGELOG.md` and `docs/ROADMAP.md` — what each release contains and what comes next.

Reference and background:

- `docs/VERSIONING.md` — how to change a workflow without breaking running runs.
- `docs/OBSERVABILITY.md` — metrics, structured logs, health probes and the example Grafana dashboard.
- `docs/TRACING.md` — how a run becomes one trace, the span names, sampling and how to look at it in Jaeger.
- `docs/UI.md` — the run explorer web ui.
- `docs/CHAOS_REPORT.md` — the fault injection suite and its latest results.
- `docs/BENCHMARKS.md` — throughput and latency on a single node, and v0.1.1 against v0.2.0.
- `docs/DECISIONS.md` — architecture decision records.
- `docs/DEFERRED.md` — what was named in a day's scope and not finished, as one table of edges with their area, kind, day and status, and the features frozen until v0.3.0.
- `docs/process/REVIEW.md` — the code review and survey taken after v0.1.0, which days 31 to 60 of the backlog are planned from.
- `docs/process/REVIEW-0.2.md` — the review of v0.2.0, which days 61 to 90 of the backlog are planned from.
- `docs/OUT_OF_SCOPE.md` — what the project explicitly does not cover.
- `docs/CONVENTIONS.md` and `docs/BACKLOG.md` — writing conventions and the development backlog.

## Development

```sh
pnpm install
docker compose up -d --wait postgres
pnpm run verify
```

`pnpm run verify` runs lint, typecheck and the test suite, in that order.

The chaos suite's Postgres restart scenario starts and stops a server of its own, so `verify` also needs the PostgreSQL 16 server binaries (`initdb` and `postgres`) on the machine: from `pg_config --bindir`, from `/usr/lib/postgresql/<version>/bin`, or from the directory `DEE_PG_BINDIR` names. `DEE_CHAOS_SCENARIOS=sigkill,postgres-restart` runs only the named chaos scenarios and `DEE_CHAOS_REPETITIONS` sets their repetitions (ADR-0079). The workloads `child-workflows`, `continue-as-new`, `updates`, `external-events` and `reset` put those features under connection faults and retried calls, and the invariant checker has a rule for each (ADR-0080).

`node scripts/deadlock-gate.mjs` checks for deadlocks. It needs Docker: it starts its own Postgres with `log_lock_waits=on` and `deadlock_timeout=100ms`, runs three parallel copies of the engine and chaos suites against it, and prints every `deadlock detected` line of the server log with its detail. It exits non-zero when it finds one. `--copies <n>` changes the number of copies and `--suite <path>` (repeatable) the files it runs. The logs and the report stay in `.deadlock-gate/`. CI runs the same script nightly and on pushes that touch the lock paths (ADR-0073).

`node scripts/quickstart.mjs` follows the quick start above literally: it reads the commands of steps 1 to 5 from this README, clones the current checkout in place of the GitHub address, starts `wf dev`, stops it with `Ctrl-C` while the payment saga waits for its approval, starts it again and sends the signal. It needs a reachable Postgres (`DATABASE_URL`) and port 8080, and exits non-zero naming the step that failed. `--source <path>` clones another checkout, `--readme <path>` follows another README. CI runs it in a clean `node:22` container on every push to `main` (ADR-0076).

`node scripts/verify-under-load.mjs` runs `pnpm run verify` three times in parallel on two CPUs, the way a slow runner would. Each copy is pinned with `taskset` and gets a database of its own. Without `--database-url <url>` it needs Docker and starts its own Postgres on the same two CPUs. `--copies <n>` and `--cpus <n>` change the shape. The logs and the report stay in `.verify-under-load/`. CI runs the same script nightly (ADR-0078).

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
