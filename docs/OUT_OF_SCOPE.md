# Out of scope

What this project does not do and does not plan to do. The list was drawn up for v0.1 and still holds.

- **Distributed consensus.** Postgres is the only coordinator: locks, leases and leader election all live there.
- **A custom storage engine.** The event log is a set of ordinary Postgres tables.
- **gRPC.** The engine speaks HTTP with JSON, and SQL.
- **A Kubernetes operator.** The image and the commands of `docs/DEPLOYMENT.md` run under any process manager.
- **Multi-region.** One deployment uses one primary database.

Two kinds of work are not on this list because they are not ruled out:

- What may come next, such as steps in other languages over HTTP, is in `docs/ROADMAP.md`.
- What exists but is not being extended until v0.3.0 is under "Frozen features" in `docs/DEFERRED.md`.
