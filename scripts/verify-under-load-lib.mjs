/**
 * The number of copies of `pnpm run verify` the load job runs in parallel
 * by default.
 */
export const DEFAULT_COPIES = 3;

/**
 * The number of CPUs the copies, and the Postgres server the script starts,
 * are pinned to by default.
 */
export const DEFAULT_CPUS = 2;

/**
 * The Postgres server settings the load job starts its database with:
 * enough connections for three copies of the whole suite.
 */
export const POSTGRES_SETTINGS = Object.freeze({
  max_connections: "300",
});

const TESTS_LINE = /^\s*Tests\s+(.*)$/m;
const FAILED_COUNT = /(\d+)\s+failed/;
const PASSED_COUNT = /(\d+)\s+passed/;
const FAILED_TEST_LINE = /^\s*FAIL\s+(.+?)\s*$/;
const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * Returns the arguments that start the `postgres` server of a container
 * with {@link POSTGRES_SETTINGS}.
 */
export function postgresArguments() {
  return Object.entries(POSTGRES_SETTINGS).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
}

/**
 * The CPU list that pins a process to the first `cpus` CPUs, in the form
 * `taskset --cpu-list` and `docker run --cpuset-cpus` take.
 */
export function cpuList(cpus) {
  if (!Number.isInteger(cpus) || cpus < 1) {
    throw new Error(`cpus must be a positive integer, got ${String(cpus)}`);
  }
  return cpus === 1 ? "0" : `0-${String(cpus - 1)}`;
}

/**
 * The name of the database copy `copy` runs against.
 */
export function databaseName(copy) {
  return `dee_load_${String(copy)}`;
}

/**
 * The connection string of the database copy `copy` runs against: `base`
 * with its database name replaced.
 */
export function databaseUrlFor(base, copy) {
  const url = new URL(base);
  url.pathname = `/${databaseName(copy)}`;
  return url.toString();
}

/**
 * Builds the command, environment and log file of each parallel copy of
 * `pnpm run verify`. Every copy runs pinned to the first `cpus` CPUs and
 * against a database of its own on the same server.
 */
export function planVerifyCopies({ copies, cpus, baseDatabaseUrl, outputDirectory }) {
  if (!Number.isInteger(copies) || copies < 1) {
    throw new Error(`copies must be a positive integer, got ${String(copies)}`);
  }
  const cpuSet = cpuList(cpus);
  return Array.from({ length: copies }, (_, index) => {
    const copy = index + 1;
    return {
      copy,
      database: databaseName(copy),
      command: "taskset",
      args: ["--cpu-list", cpuSet, "pnpm", "run", "verify"],
      env: { DATABASE_URL: databaseUrlFor(baseDatabaseUrl, copy) },
      log: `${outputDirectory}/copy-${String(copy)}.log`,
    };
  });
}

/**
 * Reads the log of one copy of `pnpm run verify` into its exit code, its
 * test counts and the files or tests vitest reported as failed. A copy
 * that never reached the tests, because formatting, lint or typecheck
 * failed first, has no counts.
 */
export function summarizeVerifyCopy(copy, exitCode, log) {
  const plain = log.replace(ANSI_ESCAPE, "");
  const tests = TESTS_LINE.exec(plain)?.[1];
  const failedNames = [
    ...new Set(
      plain
        .split(/\r?\n/)
        .map((line) => FAILED_TEST_LINE.exec(line)?.[1])
        .filter((name) => name !== undefined),
    ),
  ];
  return {
    copy,
    exitCode,
    ranTests: tests !== undefined,
    passed: Number(PASSED_COUNT.exec(tests ?? "")?.[1] ?? 0),
    failed: Number(FAILED_COUNT.exec(tests ?? "")?.[1] ?? 0),
    failedNames,
  };
}

/**
 * Decides the load job from the copy summaries: it is green only when
 * every copy exited with code 0 after running its tests.
 */
export function loadVerdict(copies) {
  const reasons = [];
  for (const copy of copies) {
    if (!copy.ranTests) {
      reasons.push(`copy ${String(copy.copy)} did not reach the tests`);
    } else if (copy.failed > 0) {
      reasons.push(`copy ${String(copy.copy)} failed ${String(copy.failed)} test(s)`);
    }
    if (copy.exitCode !== 0) {
      reasons.push(`copy ${String(copy.copy)} exited with code ${String(copy.exitCode)}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Renders the load job result as Markdown, for the terminal and for the
 * job summary of a CI run.
 */
export function formatLoadReport({ cpus, copies, verdict, durationMs }) {
  const lines = [
    `## verify under load: ${verdict.ok ? "green" : "red"}`,
    "",
    `- ${String(copies.length)} copies of \`pnpm run verify\` on ${String(cpus)} CPUs in ${String(Math.round(durationMs / 1000))} s`,
  ];
  for (const copy of copies) {
    lines.push(
      `- copy ${String(copy.copy)}: ${String(copy.passed)} passed, ${String(copy.failed)} failed, exit code ${String(copy.exitCode)}`,
    );
    for (const name of copy.failedNames) {
      lines.push(`  - failed: ${name}`);
    }
  }
  for (const reason of verdict.reasons) {
    lines.push(`- reason: ${reason}`);
  }
  return `${lines.join("\n")}\n`;
}
