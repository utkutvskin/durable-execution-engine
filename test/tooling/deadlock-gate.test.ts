import { describe, expect, it } from "vitest";
import {
  GATE_SUITES,
  countLockWaits,
  findDeadlocks,
  formatReport,
  gateVerdict,
  planCopies,
  postgresArguments,
  summarizeCopy,
} from "../../scripts/deadlock-gate-lib.mjs";

const deadlockLog = [
  "2026-12-03 09:16:26.064 UTC [1] LOG:  database system is ready to accept connections",
  "2026-12-03 09:16:26.300 UTC [91] LOG:  process 91 still waiting for ShareLock on transaction 731 after 100.084 ms",
  "2026-12-03 09:16:27.204 UTC [89] LOG:  process 89 detected deadlock while waiting for ShareLock on transaction 734 after 100.130 ms",
  "2026-12-03 09:16:27.204 UTC [89] DETAIL:  Process holding the lock: 90. Wait queue: .",
  "2026-12-03 09:16:27.204 UTC [89] ERROR:  deadlock detected",
  "2026-12-03 09:16:27.204 UTC [89] DETAIL:  Process 89 waits for ShareLock on transaction 734; blocked by process 90.",
  "\tProcess 90 waits for ShareLock on transaction 733; blocked by process 89.",
  "\tProcess 89: update tasks set state = 'COMPLETED' where id = $1",
  "\tProcess 90: update workflow_runs set status = 'COMPLETED' where id = $1",
  "2026-12-03 09:16:27.204 UTC [89] HINT:  See server log for query details.",
  "2026-12-03 09:16:27.204 UTC [89] STATEMENT:  update tasks set state = 'COMPLETED' where id = $1",
  "2026-12-03 09:16:27.300 UTC [92] LOG:  process 92 still waiting for RowExclusiveLock on relation 16390 of database 16384 after 100.051 ms",
  "2026-12-03 09:16:27.410 UTC [1] LOG:  checkpoint starting: time",
].join("\n");

describe("the deadlock gate", () => {
  it("finds a deadlock error in a postgres log with the lines postgres wrote after it", () => {
    const deadlocks = findDeadlocks(deadlockLog);

    expect(deadlocks).toHaveLength(1);
    expect(deadlocks[0]?.line).toContain("[89] ERROR:  deadlock detected");
    expect(deadlocks[0]?.details).toEqual([
      "2026-12-03 09:16:27.204 UTC [89] DETAIL:  Process 89 waits for ShareLock on transaction 734; blocked by process 90.",
      "\tProcess 90 waits for ShareLock on transaction 733; blocked by process 89.",
      "\tProcess 89: update tasks set state = 'COMPLETED' where id = $1",
      "\tProcess 90: update workflow_runs set status = 'COMPLETED' where id = $1",
      "2026-12-03 09:16:27.204 UTC [89] HINT:  See server log for query details.",
      "2026-12-03 09:16:27.204 UTC [89] STATEMENT:  update tasks set state = 'COMPLETED' where id = $1",
    ]);
  });

  it("finds no deadlock in a log with only lock waits, and counts those waits", () => {
    const waitsOnly = deadlockLog
      .split("\n")
      .filter((line) => line.includes("still waiting") || line.includes("ready to accept"))
      .join("\n");

    expect(findDeadlocks(waitsOnly)).toEqual([]);
    expect(countLockWaits(waitsOnly)).toBe(2);
    expect(countLockWaits(deadlockLog)).toBe(2);
  });

  it("starts postgres with lock waits logged and a 100 ms deadlock timeout", () => {
    const args = postgresArguments();

    expect(args).toContain("log_lock_waits=on");
    expect(args).toContain("deadlock_timeout=100ms");
    expect(args.filter((arg) => arg === "-c")).toHaveLength(args.length / 2);
  });

  it("plans three copies of the engine and chaos suites against one database, each with its own report", () => {
    const plans = planCopies({
      copies: 3,
      databaseUrl: "postgres://dee:dee@127.0.0.1:5999/dee",
      outputDirectory: "/tmp/gate",
    });

    expect(GATE_SUITES).toEqual(["packages/worker/src/engine", "packages/worker/src/chaos"]);
    expect(plans.map((plan) => plan.copy)).toEqual([1, 2, 3]);
    expect(new Set(plans.map((plan) => plan.report)).size).toBe(3);
    for (const plan of plans) {
      expect(plan.env.DATABASE_URL).toBe("postgres://dee:dee@127.0.0.1:5999/dee");
      expect(plan.args).toEqual(expect.arrayContaining(["vitest", "run", ...GATE_SUITES]));
      expect(plan.args).toContain(`--outputFile.json=${plan.report}`);
    }
    expect(() =>
      planCopies({ copies: 0, databaseUrl: "postgres://x", outputDirectory: "/tmp" }),
    ).toThrow("copies must be a positive integer");
  });

  it("reads the failed test names of a copy from its vitest json report", () => {
    const report = JSON.stringify({
      numTotalTests: 4,
      numFailedTests: 1,
      testResults: [
        {
          assertionResults: [
            { status: "passed", fullName: "engine runs a workflow" },
            { status: "failed", fullName: "flow control finishes the small namespace" },
          ],
        },
      ],
    });

    expect(summarizeCopy(2, 1, report)).toEqual({
      copy: 2,
      exitCode: 1,
      total: 4,
      failed: 1,
      failedNames: ["flow control finishes the small namespace"],
    });
    expect(summarizeCopy(3, 1, undefined)).toMatchObject({ total: 0, failed: 0 });
    expect(summarizeCopy(3, 1, "{not json")).toMatchObject({ total: 0, failedNames: [] });
  });

  it("goes red on a deadlock, on a copy that ran nothing and on a crashed copy, but not on failed tests alone", () => {
    const passed = { copy: 1, exitCode: 0, total: 10, failed: 0, failedNames: [] };
    const failedTests = { copy: 2, exitCode: 1, total: 10, failed: 2, failedNames: ["a", "b"] };

    expect(gateVerdict({ deadlocks: [], copies: [passed, failedTests] })).toEqual({
      ok: true,
      reasons: [],
    });
    expect(gateVerdict({ deadlocks: findDeadlocks(deadlockLog), copies: [passed] })).toEqual({
      ok: false,
      reasons: ["postgres logged 1 deadlock(s)"],
    });
    expect(
      gateVerdict({ deadlocks: [], copies: [{ ...passed, total: 0, exitCode: 1 }] }).reasons,
    ).toEqual(["copy 1 ran no test"]);
    expect(gateVerdict({ deadlocks: [], copies: [{ ...passed, exitCode: null }] }).reasons).toEqual(
      ["copy 1 exited with code null"],
    );
  });

  it("prints the deadlock lines it found in its report", () => {
    const deadlocks = findDeadlocks(deadlockLog);
    const copies = [{ copy: 1, exitCode: 1, total: 10, failed: 1, failedNames: ["a test"] }];
    const report = formatReport({
      deadlocks,
      lockWaits: countLockWaits(deadlockLog),
      copies,
      verdict: gateVerdict({ deadlocks, copies }),
    });

    expect(report).toContain("## deadlock gate: red");
    expect(report).toContain("- deadlocks in the postgres log: 1");
    expect(report).toContain("- lock waits over deadlock_timeout: 2");
    expect(report).toContain("  - failed: a test");
    expect(report).toContain("[89] ERROR:  deadlock detected");
    expect(report).toContain("\tProcess 90 waits for ShareLock on transaction 733");
  });
});
