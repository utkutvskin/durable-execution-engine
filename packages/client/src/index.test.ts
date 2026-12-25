import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { packageName } from "./index.ts";

describe("@dee/client package identity", () => {
  it("exposes its own package name", () => {
    expect(packageName).toBe("@dee/client");
  });

  it("loads nothing of the engine at run time", () => {
    const sources = readdirSync(import.meta.dirname).filter(
      (file) => file.endsWith(".ts") && !file.includes(".test."),
    );
    const engineImports = sources.flatMap((file) =>
      [
        ...readFileSync(`${import.meta.dirname}/${file}`, "utf8").matchAll(
          /^(import|export) (type )?[^;]*? from "@dee\/[^"]+";/gms,
        ),
      ].map((match) => ({ file, typeOnly: match[2] !== undefined })),
    );
    expect(engineImports.length).toBeGreaterThan(0);
    expect(engineImports.filter((entry) => !entry.typeOnly)).toEqual([]);
  });
});
