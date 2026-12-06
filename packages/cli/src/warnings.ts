/**
 * Warnings the `wf` binary does not print. The run explorer strips the types
 * of its browser modules with `module.stripTypeScriptTypes`, which Node 22
 * reports as experimental on every start; the warning says nothing a user of
 * `wf` can act on.
 */
export const SILENCED_WARNINGS: readonly string[] = [
  "stripTypeScriptTypes is an experimental feature",
];

/**
 * The part of `process` that `silenceKnownWarnings` replaces.
 */
export interface WarningEmitter {
  emitWarning: NodeJS.Process["emitWarning"];
}

function messageOf(warning: unknown): string {
  return warning instanceof Error ? warning.message : String(warning);
}

/**
 * Wraps `target.emitWarning` so that the warnings in `SILENCED_WARNINGS` are
 * dropped and every other warning is emitted unchanged. The `wf` binary calls
 * it once, before it runs a command.
 */
export function silenceKnownWarnings(target: WarningEmitter = process): void {
  const emit = target.emitWarning;
  const filtered = (...args: unknown[]): void => {
    const message = messageOf(args[0]);
    if (SILENCED_WARNINGS.some((silenced) => message.startsWith(silenced))) {
      return;
    }
    Reflect.apply(emit, target, args);
  };
  target.emitWarning = filtered;
}
