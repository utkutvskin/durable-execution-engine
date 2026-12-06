/**
 * The heading of the README section the quick start check follows.
 */
export const QUICK_START_HEADING = "## Quick start";

/**
 * The repository address that step 1 of the README clones.
 */
export const README_CLONE_URL = "https://github.com/utkutvskin/durable-execution-engine.git";

/**
 * The placeholder that step 4 of the README uses for the id of the run it
 * started.
 */
export const RUN_ID_PLACEHOLDER = "<runId>";

const STEP_HEADING = /^\*\*(\d+)\. (.+?)\*\*/;
const FENCE_OPEN = /^```(?:sh|bash|shell)\s*$/;
const FENCE_CLOSE = /^```\s*$/;

function quickStartSection(readme) {
  const lines = readme.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === QUICK_START_HEADING);
  if (start === -1) {
    throw new Error(`the README has no "${QUICK_START_HEADING}" section`);
  }
  const section = [];
  let fenced = false;
  for (const line of lines.slice(start + 1)) {
    if (!fenced && /^#{1,3} /.test(line)) {
      break;
    }
    if (line.startsWith("```")) {
      fenced = !fenced;
    }
    section.push(line);
  }
  return section;
}

function joinContinuations(lines) {
  const commands = [];
  let pending = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.endsWith("\\")) {
      pending += `${trimmed.slice(0, -1).trim()} `;
      continue;
    }
    commands.push(`${pending}${trimmed}`);
    pending = "";
  }
  if (pending !== "") {
    commands.push(pending.trim());
  }
  return commands;
}

/**
 * Reads the numbered steps of the README quick start: each `**N. title**`
 * line and the commands of the shell blocks that follow it, up to the next
 * step or the end of the section. Lines that continue with a backslash are
 * joined, blank lines and shell comments are dropped.
 */
export function extractQuickStart(readme) {
  const steps = [];
  let current;
  let fence;
  for (const line of quickStartSection(readme)) {
    if (fence !== undefined) {
      if (FENCE_CLOSE.test(line)) {
        current.commands.push(...joinContinuations(fence));
        fence = undefined;
      } else {
        fence.push(line);
      }
      continue;
    }
    const heading = STEP_HEADING.exec(line);
    if (heading !== null) {
      current = { step: Number(heading[1]), title: heading[2], commands: [] };
      steps.push(current);
    } else if (current !== undefined && FENCE_OPEN.test(line)) {
      fence = [];
    }
  }
  return steps;
}

function requireStep(steps, number, count) {
  const step = steps.find((entry) => entry.step === number);
  if (step === undefined) {
    throw new Error(`the quick start has no step ${String(number)}`);
  }
  if (step.commands.length !== count) {
    throw new Error(
      `step ${String(number)} of the quick start has ${String(step.commands.length)} commands, the check expects ${String(count)}`,
    );
  }
  return step;
}

function cloneFrom(clone, source, directory) {
  return clone === `git clone ${README_CLONE_URL}`
    ? `git clone ${source} ${directory}`
    : clone.replace(README_CLONE_URL, source);
}

/**
 * Turns the extracted steps into what the check runs, and fails when the
 * README no longer has the shape the check follows: step 1 clones, changes
 * into the clone and installs; step 2 starts `wf dev`; step 3 runs one
 * command; step 4 starts a run and then uses its id; step 5 runs one command.
 * Step 1 clones `source` in place of the GitHub address, into the directory
 * the GitHub address would have given, so the check runs the commit it was
 * started on.
 */
export function planQuickStart(steps, { source }) {
  const numbers = steps.map((entry) => entry.step);
  if (numbers.join(",") !== "1,2,3,4,5") {
    throw new Error(`the quick start has steps ${numbers.join(", ")}, the check expects 1 to 5`);
  }
  const install = requireStep(steps, 1, 3);
  const [clone, cd, ...setup] = install.commands;
  if (!clone.startsWith(`git clone ${README_CLONE_URL}`)) {
    throw new Error(`step 1 does not start with "git clone ${README_CLONE_URL}": ${clone}`);
  }
  const directory = /^cd (\S+)$/.exec(cd)?.[1];
  if (directory === undefined) {
    throw new Error(`step 1 does not change into the clone with "cd": ${cd}`);
  }
  const dev = requireStep(steps, 2, 1).commands[0];
  const run = requireStep(steps, 3, 1).commands[0];
  const [start, ...afterStart] = requireStep(steps, 4, 3).commands;
  if (
    start.includes(RUN_ID_PLACEHOLDER) ||
    afterStart.some((c) => !c.includes(RUN_ID_PLACEHOLDER))
  ) {
    throw new Error(
      `step 4 must start a run first and use ${RUN_ID_PLACEHOLDER} in every later command`,
    );
  }
  return {
    clone: [cloneFrom(clone, source, directory), cd, ...setup],
    directory,
    dev,
    run,
    crash: { start, afterRestart: afterStart },
    examples: requireStep(steps, 5, 1).commands[0],
  };
}

/**
 * Replaces every `<runId>` in `command` with `runId`.
 */
export function fillRunId(command, runId) {
  return command.split(RUN_ID_PLACEHOLDER).join(runId);
}

/**
 * Reads the run id that `wf run start` prints without `--wait`: its last
 * non-empty line. Throws when that line is not a run id.
 */
export function parseRunId(output) {
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .at(-1);
  if (
    line === undefined ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(line)
  ) {
    throw new Error(`wf run start did not print a run id: ${output.trim()}`);
  }
  return line;
}

/**
 * Reads the status line of `wf run describe` output, or undefined when it
 * has none.
 */
export function parseStatus(output) {
  return /^status\s+(\S+)$/m.exec(output)?.[1];
}
