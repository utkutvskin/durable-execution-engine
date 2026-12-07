# Chaos report

This report is written by the chaos suite (`packages/worker/src/chaos/chaos-suite.integration.test.ts`). Each scenario injects one kind of failure into a real Postgres, lets the engine recover, and then runs the invariant checker over every run, task, step result, timer and projection the repetition touched.

Regenerate it with:

```sh
DEE_CHAOS_REPORT=docs/CHAOS_REPORT.md pnpm exec vitest run packages/worker/src/chaos/chaos-suite.integration.test.ts
pnpm exec prettier --write docs/CHAOS_REPORT.md
```

## Result

510 repetitions across 17 scenario runs, 0 invariant violations.

| Scenario                                       | Repetitions | Runs | Faults injected | Task redeliveries | Errors survived | Violations | Slowest repetition |
| ---------------------------------------------- | ----------: | ---: | --------------: | ----------------: | --------------: | ---------: | -----------------: |
| Worker kill                                    |          30 |  120 |              60 |                60 |               0 |          0 |             515 ms |
| Database connection loss and recovery          |          30 |  180 |             239 |               454 |            1139 |          0 |             537 ms |
| Double delivery                                |          30 |  120 |             200 |               200 |               0 |          0 |              46 ms |
| Clock shifted forward and backward             |          30 |  180 |             180 |                30 |               0 |          0 |              65 ms |
| Slow disk                                      |          30 |  240 |             640 |                 9 |               0 |          0 |             117 ms |
| Network latency                                |          30 |  180 |            6054 |                84 |               0 |          0 |            1130 ms |
| Worker kill (engine)                           |          30 |  120 |              60 |                57 |               0 |          0 |            5656 ms |
| Database connection loss and recovery (engine) |          30 |  180 |             121 |               225 |             847 |          0 |             796 ms |
| Double delivery (engine)                       |          30 |  120 |             200 |               200 |               0 |          0 |              82 ms |
| Clock shifted forward and backward (engine)    |          30 |  180 |             180 |                 3 |               0 |          0 |             390 ms |
| Slow disk (engine)                             |          30 |  240 |            3450 |                26 |               0 |          0 |             382 ms |
| Network latency (engine)                       |          30 |  180 |           30376 |               140 |               0 |          0 |            1797 ms |
| Slow attempt racing a retry (engine)           |          30 |   90 |              90 |                90 |               0 |          0 |             115 ms |
| Two queues on one database (engine)            |          30 |  240 |              60 |                 5 |               0 |          0 |             347 ms |
| Clock skew between workers (engine)            |          30 |  210 |              60 |                14 |               0 |          0 |             678 ms |
| Pool smaller than concurrency (engine)         |          30 |  480 |             240 |                 0 |               0 |          0 |             153 ms |
| Runs waiting on a signal (engine)              |          30 |  240 |             120 |                 0 |               0 |          0 |             485 ms |

## Invariants

- `run-terminal-or-advancing`: A run is either terminal or has something that will move it: an open task, a pending timer, an open dead letter or a running child.
- `task-not-lost`: A task that was enqueued still exists, a leased task carries a lease token, and an acked step task left its step an outcome, a failed attempt or a dead letter.
- `step-result-written-once`: A step has at most one terminal event and one stored result, and every stored result has its event.
- `projection-consistent`: The run row equals the fold of the event log up to its own sequence number, never runs ahead of the log, and is terminal whenever the log is.
- `timer-fired-once`: A timer has at most one fired event, a fired timer has its event, and no timer fires before it is due.
- `closed-run-timers-settled`: A run that has closed keeps no pending timer: closing it cancelled them in the same transaction.
- `concurrency-limit-held`: No more runs or steps hold a slot of a concurrency key at once than its limit, and every leased task of a keyed run or step holds its slot.

The suite also reports these checks of its own:

- `workload-converged`: Every run reached a terminal state before the deadline.
- `workload-result`: Every run completed with the result its inputs determine.
- `ack-accepted-once`: A task that was delivered several times accepted one ack.
- `queue-isolation`: A task sits on the queue of its run.
- `waiting-marker`: A run parked on a signal carries the waiting marker.
- `waiting-not-stalled`: The checker counts runs parked on a signal as waiting, not as stalled.
- `waiting-run-left-alone`: The janitor creates no task for a run that waits on a signal.
- `fault-injected`: The repetition really injected a fault.
- `scenario-error`: The harness itself did not fail.

## Scenarios

### Worker kill

Two worker processes each take a task and are stopped with SIGKILL at a random point (before the step result is recorded, after it, or after the run finished but before the ack). A janitor reclaims their leases and two fresh workers finish every run.

Fidelity: Real operating system processes and a real signal. The kill lands only at the three checkpoints of the sample flow, not at an arbitrary instruction.

Seeds: 1000 to 1029.

### Database connection loss and recovery

The workers reach Postgres through a TCP proxy. At the checkpoints of the flow the proxy destroys every open connection, refuses the next reconnects, or lets a commit execute while swallowing its answer, so the worker cannot tell whether the transaction applied. A janitor reclaims what the workers could not nack.

Fidelity: The connections really die and pg really has to reconnect, but Postgres itself keeps running; a restarted server is not simulated.

Seeds: 2000 to 2029.

### Double delivery

Every task is leased, its visibility timeout expires, and it is delivered again, two to four times in all. Every delivery then runs concurrently, with random pauses between the steps of the handler, and each acks with its own lease token.

Fidelity: Real concurrent handlers over the real recorder and queue; the deliveries come from a moved clock rather than from a worker that really stalled.

Seeds: 3000 to 3029.

### Clock shifted forward and backward

Four runs wait on durable timers of 10 to 13 minutes and two runs have pending step tasks, one of them leased by a worker that vanished. The shared clock is moved backward and forward by minutes to hours several times, with two timer schedulers and a janitor ticking after every move, then jumps two days ahead.

Fidelity: The clock is an injected source, which is how every component reads time; the operating system clock is not changed.

Seeds: 4000 to 4029.

### Slow disk

Every insert, update, delete and commit takes 8 to 27 ms. Three workers with a 40 ms visibility timeout and a 15 ms heartbeat compete for eight runs, so leases expire in the middle of slow transactions and tasks are delivered to a second worker while the first is still writing.

Fidelity: The delay is added in front of write statements by a wrapper around the pool; the real disk and the real fsync are unchanged, and Postgres sees ordinary statements that arrive later.

Seeds: 5000 to 5029.

### Network latency

The workers reach Postgres through a TCP proxy that delays every packet in both directions by 2 to 9 ms, with bursts of 150 ms at some checkpoints. Two workers with an 80 ms visibility timeout and a 25 ms heartbeat compete for six runs, so heartbeats arrive late and leases are lost.

Fidelity: The delay is real packet delay on a local TCP connection; bandwidth limits, packet loss and reordering across hosts are not simulated.

Seeds: 6000 to 6029.

### Worker kill (engine)

Two worker processes each take a task and are stopped with SIGKILL at a random point (before the step result is recorded, after it, or after the run finished but before the ack). A janitor reclaims their leases and two fresh workers finish every run.

Fidelity: Real operating system processes and a real signal. The kill lands only at the three checkpoints of the sample flow, not at an arbitrary instruction.

Seeds: 101000 to 101029.

### Database connection loss and recovery (engine)

The workers reach Postgres through a TCP proxy. At the checkpoints of the flow the proxy destroys every open connection, refuses the next reconnects, or lets a commit execute while swallowing its answer, so the worker cannot tell whether the transaction applied. A janitor reclaims what the workers could not nack.

Fidelity: The connections really die and pg really has to reconnect, but Postgres itself keeps running; a restarted server is not simulated.

Seeds: 102000 to 102029.

### Double delivery (engine)

Every task is leased, its visibility timeout expires, and it is delivered again, two to four times in all. Every delivery then runs concurrently, with random pauses between the steps of the handler, and each acks with its own lease token.

Fidelity: Real concurrent handlers over the real recorder and queue; the deliveries come from a moved clock rather than from a worker that really stalled.

Seeds: 103000 to 103029.

### Clock shifted forward and backward (engine)

Four runs wait on durable timers of 10 to 13 minutes and two runs have pending step tasks, one of them leased by a worker that vanished. The shared clock is moved backward and forward by minutes to hours several times, with two timer schedulers and a janitor ticking after every move, then jumps two days ahead.

Fidelity: The clock is an injected source, which is how every component reads time; the operating system clock is not changed.

Seeds: 104000 to 104029.

### Slow disk (engine)

Every insert, update, delete and commit takes 8 to 27 ms. Three workers with a 40 ms visibility timeout and a 15 ms heartbeat compete for eight runs, so leases expire in the middle of slow transactions and tasks are delivered to a second worker while the first is still writing.

Fidelity: The delay is added in front of write statements by a wrapper around the pool; the real disk and the real fsync are unchanged, and Postgres sees ordinary statements that arrive later.

Seeds: 105000 to 105029.

### Network latency (engine)

The workers reach Postgres through a TCP proxy that delays every packet in both directions by 2 to 9 ms, with bursts of 150 ms at some checkpoints. Two workers with an 80 ms visibility timeout and a 25 ms heartbeat compete for six runs, so heartbeats arrive late and leases are lost.

Fidelity: The delay is real packet delay on a local TCP connection; bandwidth limits, packet loss and reordering across hosts are not simulated.

Seeds: 106000 to 106029.

### Slow attempt racing a retry (engine)

Three runs each start a step whose first attempt hangs on a gate while an engine holds its lease. A second engine whose clock runs ten minutes ahead sees the lease as expired, takes the task and finishes the step. The gate then opens and the first attempt ends late, with a wrong result on odd repetitions and with an error on even ones.

Fidelity: Two real engines over one database. The expired lease comes from the clock of the second engine, not from a worker that really stalled, and the first attempt ignores its abort signal on purpose.

Seeds: 107000 to 107029.

### Two queues on one database (engine)

Two pairs of engines serve two queues, each queue with its own workflow types, on one database and one shared clock. Each queue has doubling runs and a sleeping run, and one workflow task of each queue is deleted before the engines start. The clock is moved forward until the janitor of each queue has recovered its own lost task.

Fidelity: Real engines and a real janitor per queue. A task that reached the wrong queue would meet an engine that does not know its workflow type and park, which the queue check and the convergence check both catch.

Seeds: 108000 to 108029.

### Clock skew between workers (engine)

Three engines on one queue read clocks that differ by 90 seconds in both directions while the visibility timeout is 30 seconds, so each sees the leases of the others as expired or as far in the future. All three clocks advance together, and the runs include two durable sleeps. Steps pause for a few milliseconds so deliveries overlap.

Fidelity: Each engine has its own injected clock source, which is how every engine component reads time; the operating system clocks are not changed, and the database clock stays the one truth for components that use it.

Seeds: 109000 to 109029.

### Pool smaller than concurrency (engine)

Two engines each run six tasks at a time over a pool of two connections, so every task, heartbeat and loop tick competes for a connection. Sixteen runs must finish with no engine error that is not recovered.

Fidelity: Real connection pools with a real wait queue. The pressure is structural (six workers over two connections); the suite does not measure how long the waits last.

Seeds: 110000 to 110029.

### Runs waiting on a signal (engine)

Six runs park on a signal next to two ordinary runs. While they wait, the invariant checker must count them as waiting and not as stalled, and the clock moves forty minutes forward so the janitor sweeps again and again without recovering them. The signals then arrive in a random order and every run must complete with its payload.

Fidelity: Real engines and the real waiting marker of the decision loop. The wait lasts a few hundred real milliseconds and many virtual minutes; a run that waits for days is the same row for longer.

Seeds: 111000 to 111029.

## Violations

None.

## Limits

- Zero violations over ten repetitions is evidence, not proof. The workloads are small (the sample flow and a timer flow) and the fault points are the ones the harness knows about.
- A run that carries the waiting marker is reported as waiting, never as stalled, so the checker cannot tell a signal that will never come from one that is late; the signal-wait scenario sends every signal itself.
- The engine runtime scenarios use workflows with one step, one sleep or one signal wait. Child workflows, continue-as-new and compaction are not part of the chaos workloads.
- Slow disk and network latency are simulated in front of Postgres, not inside it. A real fsync stall, a full disk or a restarted server are not covered.
- Timings depend on the machine; the faults are seeded, the interleaving of the operating system scheduler is not.
