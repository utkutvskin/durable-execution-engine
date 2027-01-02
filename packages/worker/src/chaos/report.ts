import { INVARIANT_NAMES, type InvariantName } from "@dee/core/internal";
import type { ChaosScenario, RepetitionResult } from "./scenarios.ts";

const INVARIANT_TEXT: Record<InvariantName, string> = {
  "run-terminal-or-advancing":
    "A run is either terminal or has something that will move it: an open task, a pending timer, an open dead letter or a running child.",
  "task-not-lost":
    "A task that was enqueued still exists, a leased task carries a lease token, and an acked step task left its step an outcome, a failed attempt or a dead letter.",
  "step-result-written-once":
    "A step has at most one terminal event and one stored result, and every stored result has its event.",
  "step-result-scheduled":
    "Every outcome or failed attempt of a step follows that step's scheduled event in the run's history.",
  "projection-consistent":
    "The run row equals the fold of the event log up to its own sequence number, never runs ahead of the log, and is terminal whenever the log is.",
  "timer-fired-once":
    "A timer has at most one fired event, a fired timer has its event, and no timer fires before it is due.",
  "closed-run-timers-settled":
    "A run that has closed keeps no pending timer: closing it cancelled them in the same transaction.",
  "concurrency-limit-held":
    "No more runs or steps hold a slot of a concurrency key at once than its limit, and every leased task of a keyed run or step holds its slot.",
  "child-result-delivered-once":
    "A parent records at most one outcome per child and only for a child it started, and a child that closed while its parent runs left the parent its outcome.",
  "update-completed-once":
    "An update is accepted at most once and completed at most once, and only after it was accepted.",
  "event-delivered-once":
    "A wait receives at most one external event, an event reaches a run at most once and only through a wait the run started, and a wait marked as delivered has its event in the history.",
  "chain-continued-once":
    "A run is continued by at most one run, a run that continued as new has its successor, and a chain has at most one running run.",
  "reset-cut-respected":
    "A reset or forked run starts with its source's events up to the cut, and a step that finished before the cut is neither scheduled again nor given a task.",
};

const WORKLOAD_CHECKS: readonly (readonly [string, string])[] = [
  ["workload-converged", "Every run reached a terminal state before the deadline."],
  ["workload-result", "Every run completed with the result its inputs determine."],
  ["ack-accepted-once", "A task that was delivered several times accepted one ack."],
  ["queue-isolation", "A task sits on the queue of its run."],
  ["waiting-marker", "A run parked on a signal carries the waiting marker."],
  ["waiting-not-stalled", "The checker counts runs parked on a signal as waiting, not as stalled."],
  ["waiting-run-left-alone", "The janitor creates no task for a run that waits on a signal."],
  ["process-survived", "An engine process exits only when the harness kills it."],
  [
    "engines-reconnected",
    "A step starts after a restarted Postgres server is back, while runs are open.",
  ],
  ["children-started", "Every parent started all of its children."],
  ["chain-length", "Every continue-as-new chain has one run per round."],
  ["update-sent", "Every update landed within its retries."],
  ["event-sent", "Every external event was stored within its retries."],
  ["reset-point-reached", "Every run to be reset reached the step it is reset to."],
  ["fault-injected", "The repetition really injected a fault."],
  ["scenario-error", "The harness itself did not fail."],
];

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function forScenario(
  results: readonly RepetitionResult[],
  scenario: ChaosScenario,
): RepetitionResult[] {
  return results.filter(
    (result) => result.scenario === scenario.name && result.runtime === scenario.runtime,
  );
}

function label(scenario: ChaosScenario): string {
  return scenario.runtime === "engine" ? `${scenario.title} (engine)` : scenario.title;
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * Renders the markdown of `docs/CHAOS_REPORT.md` from the results of a chaos
 * suite run. The report states the verdict first, then one row per scenario,
 * the invariants and checks behind the verdict, what each scenario injects
 * and how faithfully, and every violation in full.
 */
export function renderChaosReport(
  scenarios: readonly ChaosScenario[],
  results: readonly RepetitionResult[],
): string {
  const violations = results.flatMap((result) =>
    result.violations.map((violation) => ({ result, violation })),
  );
  const lines: string[] = [
    "# Chaos report",
    "",
    "This report is written by the chaos suite (`packages/worker/src/chaos/chaos-suite.integration.test.ts`). Each scenario injects one kind of failure into a real Postgres, lets the engine recover, and then runs the invariant checker over every run, task, step result, timer and projection the repetition touched.",
    "",
    "Regenerate it with:",
    "",
    "```sh",
    "DEE_CHAOS_REPORT=docs/CHAOS_REPORT.md pnpm exec vitest run packages/worker/src/chaos/chaos-suite.integration.test.ts",
    "pnpm exec prettier --write docs/CHAOS_REPORT.md",
    "```",
    "",
    "## Result",
    "",
    `${String(results.length)} repetitions across ${String(scenarios.length)} scenario runs, ${String(violations.length)} invariant violations.`,
    "",
    "| Scenario | Repetitions | Runs | Faults injected | Task redeliveries | Errors survived | Violations | Slowest repetition |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const scenario of scenarios) {
    const own = forScenario(results, scenario);
    lines.push(
      `| ${label(scenario)} | ${String(own.length)} | ${String(sum(own.map((entry) => entry.runs)))} | ${String(sum(own.map((entry) => entry.faults)))} | ${String(sum(own.map((entry) => entry.redeliveries)))} | ${String(sum(own.map((entry) => entry.survivedErrors)))} | ${String(sum(own.map((entry) => entry.violations.length)))} | ${String(Math.max(0, ...own.map((entry) => entry.durationMs)))} ms |`,
    );
  }
  lines.push("", "## Invariants", "");
  for (const name of INVARIANT_NAMES) {
    lines.push(`- \`${name}\`: ${INVARIANT_TEXT[name]}`);
  }
  lines.push("", "The suite also reports these checks of its own:", "");
  for (const [name, text] of WORKLOAD_CHECKS) {
    lines.push(`- \`${name}\`: ${text}`);
  }
  lines.push("", "## Scenarios", "");
  for (const scenario of scenarios) {
    const own = forScenario(results, scenario);
    const seeds = own.map((entry) => entry.seed);
    lines.push(
      `### ${label(scenario)}`,
      "",
      scenario.injection,
      "",
      `Fidelity: ${scenario.fidelity}`,
      "",
      `Seeds: ${seeds.length === 0 ? "none" : `${String(Math.min(...seeds))} to ${String(Math.max(...seeds))}`}.`,
      "",
    );
  }
  lines.push("## Violations", "");
  if (violations.length === 0) {
    lines.push("None.", "");
  } else {
    lines.push(
      "| Scenario | Repetition | Seed | Check | Run | Detail |",
      "| --- | ---: | ---: | --- | --- | --- |",
    );
    for (const { result, violation } of violations) {
      lines.push(
        `| ${result.scenario} | ${String(result.repetition)} | ${String(result.seed)} | ${violation.check} | ${violation.runId ?? "-"} | ${escapeCell(violation.detail)} |`,
      );
    }
    lines.push("");
  }
  lines.push(
    "## Limits",
    "",
    "- Zero violations over the repetitions above is evidence, not proof. The workloads are small (the sample flow and a timer flow) and the fault points are the ones the harness knows about.",
    "- A run that carries the waiting marker is reported as waiting, never as stalled, so the checker cannot tell a signal that will never come from one that is late; the signal-wait scenario sends every signal itself.",
    "- The engine fault scenarios use workflows with one step, one sleep or one signal wait. Child workflows, continue-as-new, updates, external events and resets have a scenario each, under connection faults only. Compaction is not part of the chaos workloads.",
    "- Slow disk and network latency are simulated in front of Postgres, not inside it. A real fsync stall and a full disk are not covered. The restarted server is real, but it runs with fsync off, so a power cut that loses unflushed writes is not covered either.",
    "- The SIGKILL scenario runs engine processes only; the recorder runtime is killed at its three checkpoints by the worker kill scenario.",
    "- Timings depend on the machine; the faults are seeded, the interleaving of the operating system scheduler is not.",
    "",
  );
  return lines.join("\n");
}
