/**
 * The package name as declared in `package.json`, used by workspace
 * resolution tests to confirm this package is wired up correctly.
 */
export const packageName = "@dee/client";

export { ApiError } from "./api-call.ts";
export type { ClientOptions } from "./api-call.ts";
export { createClient } from "./client.ts";
export type { Client, StartOptions } from "./client.ts";
export { RunNotCompletedError, UpdateFailedError, WaitTimeoutError } from "./errors.ts";
export type { RecordedFailure } from "./errors.ts";
export type { CallArguments, ResultOptions, RunHandle, SignalCallOptions } from "./run-handle.ts";
export type { RunState } from "./run-chain.ts";
export type { UpdateCallOptions } from "./run-update.ts";
