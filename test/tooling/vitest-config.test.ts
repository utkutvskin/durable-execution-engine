import { describe, expect, it } from "vitest";
import config from "../../vitest.config.ts";

describe("vitest.config.ts", () => {
  it("sets a test and a hook timeout above the polling helpers", () => {
    expect(config.test?.testTimeout).toBeGreaterThanOrEqual(30_000);
    expect(config.test?.hookTimeout).toBeGreaterThanOrEqual(config.test?.testTimeout ?? 0);
  });

  it("gives expect.poll a default timeout that fits a first decision on a loaded runner", () => {
    const timeout = config.test?.expect?.poll?.timeout ?? 0;
    expect(timeout).toBeGreaterThanOrEqual(10_000);
    expect(timeout).toBeLessThan(config.test?.testTimeout ?? 0);
  });
});
