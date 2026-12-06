import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  extractQuickStart,
  fillRunId,
  parseRunId,
  parseStatus,
  planQuickStart,
} from "./quickstart-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
  options: {
    source: { type: "string", default: root },
    readme: { type: "string" },
    workdir: { type: "string" },
  },
});

const source = values.source;
const readmePath =
  values.readme ??
  (existsSync(source) && statSync(source).isDirectory()
    ? path.join(source, "README.md")
    : path.join(root, "README.md"));
const workdir = values.workdir ?? mkdtempSync(path.join(tmpdir(), "quickstart-"));
const plan = planQuickStart(extractQuickStart(readFileSync(readmePath, "utf8")), { source });
const checkout = path.join(workdir, plan.directory);

class StepFailure extends Error {}

let currentStep = 0;
let dev;

function announce(step, title) {
  currentStep = step;
  process.stdout.write(`\n== step ${String(step)}: ${title}\n`);
}

function run(command, { cwd = checkout, timeoutMs = 180_000, shown = [command] } = {}) {
  process.stdout.write(shown.map((line) => `$ ${line}\n`).join(""));
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-c", command], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(output);
      } else {
        reject(
          new StepFailure(
            `"${command}" exited with ${code === null ? `signal ${String(signal)}` : `code ${String(code)}`}`,
          ),
        );
      }
    });
  });
}

function startDev() {
  process.stdout.write(`$ ${plan.dev} &\n`);
  const child = spawn("sh", ["-c", plan.dev], {
    cwd: checkout,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const state = { child, output: "", exited: false, code: null };
  const record = (chunk) => {
    state.output += chunk;
    process.stdout.write(`[wf dev] ${String(chunk).replace(/\n(?!$)/g, "\n[wf dev] ")}`);
  };
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  state.closed = new Promise((resolve) => {
    child.on("close", (code) => {
      state.exited = true;
      state.code = code;
      resolve(code);
    });
  });
  return state;
}

async function until(description, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await check();
    if (result) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new StepFailure(`${description} within ${String(timeoutMs / 1000)} s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function waitForDev(state) {
  await until(
    "wf dev did not print its address",
    () => {
      if (state.exited) {
        throw new StepFailure(
          `"${plan.dev}" exited with code ${String(state.code)} before it listened`,
        );
      }
      return state.output.includes("api and ui listening on ");
    },
    180_000,
  );
}

async function pressCtrlC(state) {
  process.kill(-state.child.pid, "SIGINT");
  await until("wf dev did not stop after Ctrl-C", () => state.exited, 30_000);
}

async function describe(runId) {
  return run(`npx wf run describe ${runId} --history`);
}

async function main() {
  announce(1, "get the code and the dependencies");
  await run(["set -e", ...plan.clone].join("\n"), {
    cwd: workdir,
    timeoutMs: 600_000,
    shown: plan.clone,
  });

  announce(2, "start the environment");
  dev = startDev();
  await waitForDev(dev);

  announce(3, "run a workflow");
  const hello = await run(plan.run);
  if (parseStatus(hello) !== "COMPLETED" || !hello.includes('{"greeting":"hello, ada"}')) {
    throw new StepFailure(
      'the hello run did not print status COMPLETED and {"greeting":"hello, ada"}',
    );
  }

  announce(4, "watch it survive a crash");
  const runId = parseRunId(await run(plan.crash.start));
  await until(
    "the payment saga did not start waiting for its approval",
    async () => (await describe(runId)).includes("timer_started"),
    60_000,
  );
  await pressCtrlC(dev);
  dev = startDev();
  await waitForDev(dev);
  let last = "";
  for (const command of plan.crash.afterRestart) {
    last = await run(fillRunId(command, runId));
  }
  if (parseStatus(last) !== "COMPLETED") {
    await until(
      "the payment saga did not complete after the restart and the approval",
      async () => parseStatus(await describe(runId)) === "COMPLETED",
      60_000,
    );
  }

  announce(5, "run both bundled examples end to end");
  await run(plan.examples, { timeoutMs: 300_000 });
}

async function stopDev() {
  if (dev === undefined || dev.exited) {
    return;
  }
  try {
    process.kill(-dev.child.pid, "SIGINT");
  } catch {
    return;
  }
  const stopped = await Promise.race([
    dev.closed.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 15_000)),
  ]);
  if (!stopped) {
    process.kill(-dev.child.pid, "SIGKILL");
  }
}

try {
  await main();
  await stopDev();
  process.stdout.write("\nthe README quick start passed, steps 1 to 5\n");
} catch (error) {
  await stopDev();
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `\nthe README quick start failed at step ${String(currentStep)}: ${message}\n`,
  );
  process.exitCode = 1;
}
