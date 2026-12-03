import { spawn, execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  DEFAULT_COPIES,
  GATE_SUITES,
  countLockWaits,
  findDeadlocks,
  formatReport,
  gateVerdict,
  planCopies,
  postgresArguments,
  summarizeCopy,
} from "./deadlock-gate-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    copies: { type: "string", default: String(DEFAULT_COPIES) },
    out: { type: "string", default: ".deadlock-gate" },
    image: { type: "string", default: "postgres:16" },
    suite: { type: "string", multiple: true },
  },
});

const outputDirectory = path.resolve(root, values.out);
mkdirSync(outputDirectory, { recursive: true });

function docker(...args) {
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function waitForPostgres(container) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      docker("exec", container, "pg_isready", "-h", "127.0.0.1", "-U", "dee", "-d", "dee");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error("postgres did not become ready within 60 seconds");
}

function runCopy(plan) {
  const log = openSync(plan.log, "w");
  return new Promise((resolve) => {
    const child = spawn(plan.command, plan.args, {
      cwd: root,
      env: { ...process.env, ...plan.env },
      stdio: ["ignore", log, log],
    });
    child.on("close", (code) => {
      closeSync(log);
      let report;
      try {
        report = readFileSync(plan.report, "utf8");
      } catch {
        report = undefined;
      }
      resolve(summarizeCopy(plan.copy, code, report));
    });
  });
}

function saveServerLog(container) {
  const file = path.join(outputDirectory, "postgres.log");
  const fd = openSync(file, "w");
  try {
    execFileSync("docker", ["logs", container], { stdio: ["ignore", fd, fd] });
  } finally {
    closeSync(fd);
  }
  return readFileSync(file, "utf8");
}

const container = docker(
  "run",
  "--detach",
  "--env",
  "POSTGRES_USER=dee",
  "--env",
  "POSTGRES_PASSWORD=dee",
  "--env",
  "POSTGRES_DB=dee",
  "--publish",
  "127.0.0.1::5432",
  values.image,
  ...postgresArguments(),
).trim();

let exitCode = 1;
try {
  await waitForPostgres(container);
  const address = docker("port", container, "5432/tcp").split("\n")[0]?.trim() ?? "";
  const databaseUrl = `postgres://dee:dee@${address}/dee`;
  const plans = planCopies({
    copies: Number(values.copies),
    databaseUrl,
    outputDirectory,
    suites: values.suite ?? GATE_SUITES,
  });
  process.stdout.write(
    `running ${String(plans.length)} copies of ${(values.suite ?? GATE_SUITES).join(", ")} against ${address}\n`,
  );
  const copies = await Promise.all(plans.map(runCopy));
  const serverLog = saveServerLog(container);
  const deadlocks = findDeadlocks(serverLog);
  const verdict = gateVerdict({ deadlocks, copies });
  const report = formatReport({ deadlocks, lockWaits: countLockWaits(serverLog), copies, verdict });
  writeFileSync(path.join(outputDirectory, "report.md"), report);
  process.stdout.write(report);
  if (process.env["GITHUB_STEP_SUMMARY"]) {
    appendFileSync(process.env["GITHUB_STEP_SUMMARY"], report);
  }
  exitCode = verdict.ok ? 0 : 1;
} finally {
  docker("rm", "--force", container);
}
process.exitCode = exitCode;
