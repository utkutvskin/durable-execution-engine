import { execFileSync, spawn } from "node:child_process";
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
  DEFAULT_CPUS,
  cpuList,
  formatLoadReport,
  loadVerdict,
  planVerifyCopies,
  postgresArguments,
  summarizeVerifyCopy,
} from "./verify-under-load-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    copies: { type: "string", default: String(DEFAULT_COPIES) },
    cpus: { type: "string", default: String(DEFAULT_CPUS) },
    out: { type: "string", default: ".verify-under-load" },
    image: { type: "string", default: "postgres:16" },
    "database-url": { type: "string" },
  },
});

const cpus = Number(values.cpus);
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

async function startPostgres() {
  const container = docker(
    "run",
    "--detach",
    "--cpuset-cpus",
    cpuList(cpus),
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
  await waitForPostgres(container);
  const address = docker("port", container, "5432/tcp").split("\n")[0]?.trim() ?? "";
  return { container, databaseUrl: `postgres://dee:dee@${address}/dee` };
}

function recreateDatabase(baseDatabaseUrl, database) {
  execFileSync(
    "psql",
    [
      baseDatabaseUrl,
      "--quiet",
      "--set",
      "ON_ERROR_STOP=1",
      "--command",
      `drop database if exists ${database} with (force)`,
      "--command",
      `create database ${database}`,
    ],
    { stdio: "inherit" },
  );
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
      resolve(summarizeVerifyCopy(plan.copy, code, readFileSync(plan.log, "utf8")));
    });
  });
}

const started = values["database-url"] === undefined ? await startPostgres() : undefined;
const baseDatabaseUrl = values["database-url"] ?? started?.databaseUrl ?? "";
let exitCode = 1;
try {
  const plans = planVerifyCopies({
    copies: Number(values.copies),
    cpus,
    baseDatabaseUrl,
    outputDirectory,
  });
  for (const plan of plans) {
    recreateDatabase(baseDatabaseUrl, plan.database);
  }
  process.stdout.write(
    `running ${String(plans.length)} copies of pnpm run verify on cpus ${cpuList(cpus)}\n`,
  );
  const startedAt = Date.now();
  const copies = await Promise.all(plans.map(runCopy));
  const verdict = loadVerdict(copies);
  const report = formatLoadReport({ cpus, copies, verdict, durationMs: Date.now() - startedAt });
  writeFileSync(path.join(outputDirectory, "report.md"), report);
  process.stdout.write(report);
  if (process.env["GITHUB_STEP_SUMMARY"]) {
    appendFileSync(process.env["GITHUB_STEP_SUMMARY"], report);
  }
  exitCode = verdict.ok ? 0 : 1;
} finally {
  if (started !== undefined) {
    docker("rm", "--force", started.container);
  }
}
process.exitCode = exitCode;
