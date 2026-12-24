import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ESLint, type Linter } from "eslint";
import { describe, expect, it } from "vitest";

interface RootPackageJson {
  scripts: Record<string, string>;
}

const rootPackageJson = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as RootPackageJson;

describe("root package.json", () => {
  it("runs lint, then typecheck, then test, in that order, from a single verify script", () => {
    const verify = rootPackageJson.scripts["verify"];
    expect(verify).toBeDefined();
    if (verify === undefined) {
      throw new Error("unreachable: asserted above");
    }

    const lintIndex = verify.indexOf("run lint");
    const typecheckIndex = verify.indexOf("run typecheck");
    const testIndex = verify.indexOf("run test");

    expect(lintIndex).toBeGreaterThanOrEqual(0);
    expect(typecheckIndex).toBeGreaterThan(lintIndex);
    expect(testIndex).toBeGreaterThan(typecheckIndex);
  });

  it("lets lint pass with a warning only from the function length rule", async () => {
    expect(rootPackageJson.scripts["lint"]).toBe("eslint .");
    const eslint = new ESLint({ cwd: fileURLToPath(new URL("../../", import.meta.url)) });
    for (const file of ["packages/core/src/index.ts", "packages/core/src/index.test.ts"]) {
      const config = (await eslint.calculateConfigForFile(file)) as Linter.Config;
      const warnings = Object.entries(config.rules ?? {})
        .filter(([, entry]) => Array.isArray(entry) && entry[0] === 1)
        .map(([name]) => name);
      expect(warnings).toEqual(["function-length/long-function"]);
      expect(config.linterOptions?.reportUnusedDisableDirectives).toBe(2);
    }
  });

  it("checks formatting before anything else in verify", () => {
    const verify = rootPackageJson.scripts["verify"] ?? "";
    expect(verify.startsWith("pnpm run format:check")).toBe(true);
    expect(rootPackageJson.scripts["format:check"]).toBe("prettier --check .");
  });
});
