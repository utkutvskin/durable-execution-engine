/**
 * The test files the gate runs: the engine suites and the chaos suites.
 */
export const GATE_SUITES = Object.freeze([
  "packages/worker/src/engine",
  "packages/worker/src/chaos",
]);

/**
 * The number of parallel copies of the suites the gate runs by default.
 */
export const DEFAULT_COPIES = 3;

/**
 * The Postgres server settings the gate starts its database with.
 */
export const POSTGRES_SETTINGS = Object.freeze({
  log_lock_waits: "on",
  deadlock_timeout: "100ms",
  log_line_prefix: "%m [%p] ",
  max_connections: "300",
});

const DEADLOCK_LINE = /\bERROR:\s+deadlock detected\b/;
const LOCK_WAIT_LINE = /\bLOG:\s+process \d+ still waiting for\b/;
const FOLLOW_UP_LINE = /\[(\d+)\]\s+(DETAIL|HINT|CONTEXT|STATEMENT|QUERY):/;
const PID = /\[(\d+)\]\s+ERROR:/;

/**
 * Returns the arguments that start the `postgres` server of a container
 * with {@link POSTGRES_SETTINGS}.
 */
export function postgresArguments() {
  return Object.entries(POSTGRES_SETTINGS).flatMap(([name, value]) => ["-c", `${name}=${value}`]);
}

/**
 * Finds every `deadlock detected` error in a Postgres server log, each
 * with the detail, hint and statement lines Postgres wrote after it for
 * the same process.
 */
export function findDeadlocks(log) {
  const lines = log.split(/\r?\n/);
  const found = [];
  lines.forEach((line, index) => {
    if (!DEADLOCK_LINE.test(line)) {
      return;
    }
    const pid = PID.exec(line)?.[1];
    const details = [];
    for (const next of lines.slice(index + 1)) {
      const followUp = FOLLOW_UP_LINE.exec(next);
      const continues = /^\s/.test(next) && next.trim() !== "";
      if (!continues && (followUp === null || followUp[1] !== pid)) {
        break;
      }
      details.push(next);
    }
    found.push({ line, details });
  });
  return found;
}

/**
 * Counts the lock waits that `log_lock_waits` reported in a Postgres
 * server log.
 */
export function countLockWaits(log) {
  return log.split(/\r?\n/).filter((line) => LOCK_WAIT_LINE.test(line)).length;
}

/**
 * Builds the command and environment of each parallel copy of the
 * suites. Every copy writes its own vitest JSON report.
 */
export function planCopies({ copies, databaseUrl, outputDirectory, suites = GATE_SUITES }) {
  if (!Number.isInteger(copies) || copies < 1) {
    throw new Error(`copies must be a positive integer, got ${String(copies)}`);
  }
  if (suites.length === 0) {
    throw new Error("the gate needs at least one suite to run");
  }
  return Array.from({ length: copies }, (_, index) => {
    const copy = index + 1;
    const report = `${outputDirectory}/copy-${String(copy)}.json`;
    return {
      copy,
      command: "pnpm",
      args: [
        "exec",
        "vitest",
        "run",
        ...suites,
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${report}`,
      ],
      env: { DATABASE_URL: databaseUrl },
      log: `${outputDirectory}/copy-${String(copy)}.log`,
      report,
    };
  });
}

/**
 * Reads a vitest JSON report into the counts and the names of the failed
 * tests. A missing or unreadable report counts as a copy that ran no test.
 */
export function summarizeCopy(copy, exitCode, reportJson) {
  let report;
  try {
    report = JSON.parse(reportJson ?? "");
  } catch {
    report = undefined;
  }
  const total = Number(report?.numTotalTests ?? 0);
  const failed = Number(report?.numFailedTests ?? 0);
  const failedNames = (report?.testResults ?? []).flatMap((file) =>
    (file.assertionResults ?? [])
      .filter((test) => test.status === "failed")
      .map((test) => test.fullName ?? test.title ?? ""),
  );
  return { copy, exitCode, total, failed, failedNames };
}

/**
 * Decides the gate from the deadlocks found and the copy summaries. The
 * gate fails on any deadlock, and on a copy that ran no test or ended
 * other than by passing or failing tests. Failed tests alone are
 * reported but do not fail the gate.
 */
export function gateVerdict({ deadlocks, copies }) {
  const reasons = [];
  if (deadlocks.length > 0) {
    reasons.push(`postgres logged ${String(deadlocks.length)} deadlock(s)`);
  }
  for (const copy of copies) {
    if (copy.total === 0) {
      reasons.push(`copy ${String(copy.copy)} ran no test`);
    } else if (copy.exitCode !== 0 && copy.exitCode !== 1) {
      reasons.push(`copy ${String(copy.copy)} exited with code ${String(copy.exitCode)}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Renders the gate result as Markdown, for the terminal and for the job
 * summary of a CI run.
 */
export function formatReport({ deadlocks, lockWaits, copies, verdict }) {
  const lines = [
    `## deadlock gate: ${verdict.ok ? "green" : "red"}`,
    "",
    `- deadlocks in the postgres log: ${String(deadlocks.length)}`,
    `- lock waits over deadlock_timeout: ${String(lockWaits)}`,
  ];
  for (const copy of copies) {
    lines.push(
      `- copy ${String(copy.copy)}: ${String(copy.total)} tests, ${String(copy.failed)} failed, exit code ${String(copy.exitCode)}`,
    );
    for (const name of copy.failedNames) {
      lines.push(`  - failed: ${name}`);
    }
  }
  for (const reason of verdict.reasons) {
    lines.push(`- reason: ${reason}`);
  }
  if (deadlocks.length > 0) {
    lines.push("", "```");
    for (const deadlock of deadlocks) {
      lines.push(deadlock.line, ...deadlock.details);
    }
    lines.push("```");
  }
  return `${lines.join("\n")}\n`;
}
