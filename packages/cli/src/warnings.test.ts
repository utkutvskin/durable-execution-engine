import { describe, expect, it } from "vitest";
import { silenceKnownWarnings, type WarningEmitter } from "./warnings.ts";

function recorder(): { target: WarningEmitter; emitted: unknown[][] } {
  const emitted: unknown[][] = [];
  const target: WarningEmitter = {
    emitWarning: (...args: unknown[]) => {
      emitted.push(args);
    },
  };
  return { target, emitted };
}

describe("silenceKnownWarnings", () => {
  it("drops the stripTypeScriptTypes experimental warning", () => {
    const { target, emitted } = recorder();
    silenceKnownWarnings(target);
    target.emitWarning(
      "stripTypeScriptTypes is an experimental feature and might change at any time",
      "ExperimentalWarning",
    );
    expect(emitted).toEqual([]);
  });

  it("drops it when it arrives as an error object", () => {
    const { target, emitted } = recorder();
    silenceKnownWarnings(target);
    target.emitWarning(new Error("stripTypeScriptTypes is an experimental feature"));
    expect(emitted).toEqual([]);
  });

  it("passes every other warning through with its arguments unchanged", () => {
    const { target, emitted } = recorder();
    silenceKnownWarnings(target);
    target.emitWarning("something else is deprecated", "DeprecationWarning", "DEP0001");
    target.emitWarning("WASI is an experimental feature", "ExperimentalWarning");
    expect(emitted).toEqual([
      ["something else is deprecated", "DeprecationWarning", "DEP0001"],
      ["WASI is an experimental feature", "ExperimentalWarning"],
    ]);
  });
});
