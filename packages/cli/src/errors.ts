export { ApiError } from "@dee/client";

/**
 * An error the cli reports as a plain message with a non zero exit code, as
 * opposed to a bug, which is reported with its stack.
 */
export class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}
