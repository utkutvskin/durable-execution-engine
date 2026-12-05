import { describe, expect, it } from "vitest";
import type { LogFields, Logger } from "@dee/core";
import { ZombieAttemptError } from "@dee/worker";
import { logEngineError } from "./engine-errors.ts";

function recordingLogger(): { logger: Logger; lines: [string, string, LogFields | undefined][] } {
  const lines: [string, string, LogFields | undefined][] = [];
  const logger: Logger = {
    debug: (message, fields) => lines.push(["debug", message, fields]),
    info: (message, fields) => lines.push(["info", message, fields]),
    warn: (message, fields) => lines.push(["warn", message, fields]),
    error: (message, fields) => lines.push(["error", message, fields]),
    child: () => logger,
  };
  return { logger, lines };
}

describe("engine error logging", () => {
  it("logs a zombie attempt with its task id", () => {
    const { logger, lines } = recordingLogger();

    logEngineError(logger, new ZombieAttemptError("task-7"));

    expect(lines).toEqual([
      [
        "error",
        "zombie attempt",
        { taskId: "task-7", error: new ZombieAttemptError("task-7").message },
      ],
    ]);
  });

  it("logs any other error as a worker error with its message", () => {
    const { logger, lines } = recordingLogger();

    logEngineError(logger, new Error("poll failed"));
    logEngineError(logger, "plain");

    expect(lines).toEqual([
      ["error", "worker error", { error: "poll failed" }],
      ["error", "worker error", { error: "plain" }],
    ]);
  });
});
