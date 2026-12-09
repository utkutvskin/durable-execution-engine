import { describe, expect, it } from "vitest";
import {
  DEFAULT_COPIES,
  DEFAULT_CPUS,
  cpuList,
  databaseUrlFor,
  formatLoadReport,
  loadVerdict,
  planVerifyCopies,
  postgresArguments,
  summarizeVerifyCopy,
} from "../../scripts/verify-under-load-lib.mjs";

const ESC = String.fromCharCode(27);

const greenLog = [
  "> durable-execution-engine@0.2.0 verify",
  "All matched files use Prettier code style!",
  ` ${ESC}[2m Test Files ${ESC}[22m ${ESC}[1m${ESC}[32m248 passed${ESC}[39m${ESC}[22m (248)`,
  ` ${ESC}[2m     Tests ${ESC}[22m ${ESC}[1m${ESC}[32m1880 passed${ESC}[39m${ESC}[22m (1880)`,
].join("\n");

const redLog = [
  " FAIL  packages/worker/src/engine/batch.integration.test.ts > batch operations in the engine > terminates runs",
  "Error: Test timed out in 30000ms.",
  " FAIL  packages/worker/src/engine/batch.integration.test.ts > batch operations in the engine > terminates runs",
  " Test Files  1 failed | 247 passed (248)",
  "      Tests  1 failed | 1879 passed (1880)",
].join("\n");

describe("verify under load", () => {
  it("runs three copies on two CPUs by default", () => {
    expect(DEFAULT_COPIES).toBe(3);
    expect(DEFAULT_CPUS).toBe(2);
    expect(cpuList(DEFAULT_CPUS)).toBe("0-1");
    expect(cpuList(1)).toBe("0");
    expect(() => cpuList(0)).toThrow(/positive integer/);
  });

  it("pins every copy of pnpm run verify to the CPU list and gives it a database of its own", () => {
    const plans = planVerifyCopies({
      copies: 3,
      cpus: 2,
      baseDatabaseUrl: "postgres://dee:dee@127.0.0.1:5432/dee",
      outputDirectory: "/out",
    });

    expect(plans.map((plan) => plan.args)).toEqual(
      Array.from({ length: 3 }, () => ["--cpu-list", "0-1", "pnpm", "run", "verify"]),
    );
    expect(plans.every((plan) => plan.command === "taskset")).toBe(true);
    expect(plans.map((plan) => plan.env.DATABASE_URL)).toEqual([
      "postgres://dee:dee@127.0.0.1:5432/dee_load_1",
      "postgres://dee:dee@127.0.0.1:5432/dee_load_2",
      "postgres://dee:dee@127.0.0.1:5432/dee_load_3",
    ]);
    expect(plans.map((plan) => plan.log)).toEqual([
      "/out/copy-1.log",
      "/out/copy-2.log",
      "/out/copy-3.log",
    ]);
    expect(() =>
      planVerifyCopies({
        copies: 0,
        cpus: 2,
        baseDatabaseUrl: "postgres://x/y",
        outputDirectory: "/o",
      }),
    ).toThrow(/positive integer/);
  });

  it("keeps the query of the base url when it swaps the database", () => {
    expect(databaseUrlFor("postgres://dee:dee@localhost:5432/dee?sslmode=disable", 2)).toBe(
      "postgres://dee:dee@localhost:5432/dee_load_2?sslmode=disable",
    );
  });

  it("starts postgres with enough connections for three copies of the suite", () => {
    expect(postgresArguments()).toEqual(["-c", "max_connections=300"]);
  });

  it("reads the counts of a green copy through the colors vitest prints", () => {
    expect(summarizeVerifyCopy(1, 0, greenLog)).toEqual({
      copy: 1,
      exitCode: 0,
      ranTests: true,
      passed: 1880,
      failed: 0,
      failedNames: [],
    });
  });

  it("names each failed test of a red copy once", () => {
    const summary = summarizeVerifyCopy(2, 1, redLog);

    expect(summary).toMatchObject({ ranTests: true, passed: 1879, failed: 1 });
    expect(summary.failedNames).toEqual([
      "packages/worker/src/engine/batch.integration.test.ts > batch operations in the engine > terminates runs",
    ]);
  });

  it("is green only when every copy ran its tests and exited with code 0", () => {
    const green = summarizeVerifyCopy(1, 0, greenLog);
    const red = summarizeVerifyCopy(2, 1, redLog);
    const lint = summarizeVerifyCopy(3, 1, "eslint found 2 problems");

    expect(loadVerdict([green, { ...green, copy: 2 }, { ...green, copy: 3 }])).toEqual({
      ok: true,
      reasons: [],
    });
    expect(loadVerdict([green, red, lint]).reasons).toEqual([
      "copy 2 failed 1 test(s)",
      "copy 2 exited with code 1",
      "copy 3 did not reach the tests",
      "copy 3 exited with code 1",
    ]);
    expect(loadVerdict([{ ...green, exitCode: null }]).ok).toBe(false);
  });

  it("reports every copy and the failed tests in the job summary", () => {
    const copies = [summarizeVerifyCopy(1, 0, greenLog), summarizeVerifyCopy(2, 1, redLog)];
    const report = formatLoadReport({
      cpus: 2,
      copies,
      verdict: loadVerdict(copies),
      durationMs: 612_400,
    });

    expect(report).toContain("## verify under load: red");
    expect(report).toContain("- 2 copies of `pnpm run verify` on 2 CPUs in 612 s");
    expect(report).toContain("- copy 1: 1880 passed, 0 failed, exit code 0");
    expect(report).toContain("  - failed: packages/worker/src/engine/batch.integration.test.ts");
    expect(report).toContain("- reason: copy 2 failed 1 test(s)");
  });
});
