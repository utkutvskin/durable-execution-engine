import { describe, expect, it } from "vitest";
import { assertScope, renameScopeInText } from "../../scripts/rename-scope-lib.mjs";

describe("the scope in a text", () => {
  it("is renamed in imports, escaped patterns, versions, globs and prose", () => {
    const rename = (text: string): string => renameScopeInText(text, "@old", "@new-name");
    expect(rename('import { a } from "@old/core/internal";')).toBe(
      'import { a } from "@new-name/core/internal";',
    );
    expect(rename("/@old\\/\\w+/")).toBe("/@new-name\\/\\w+/");
    expect(rename("node_modules/@old/cli, `@old/*` and @old/core@0.2.1")).toBe(
      "node_modules/@new-name/cli, `@new-name/*` and @new-name/core@0.2.1",
    );
    expect(rename("the scope is @old.")).toBe("the scope is @new-name.");
  });

  it("stays in longer names, in addresses and without its at sign", () => {
    const text = "@older/a @old-b/a postgres://old:old@old:5432/old me@old.example old.history";
    expect(renameScopeInText(text, "@old", "@new")).toBe(text);
  });
});

describe("the name of a scope", () => {
  it.each(["@acme", "@a", "@a-1", "@0x"])("accepts %s", (scope) => {
    expect(() => {
      assertScope(scope);
    }).not.toThrow();
  });

  it.each(["acme", "@", "@Acme", "@acme/core", "@-acme", "@acme-", "@a b", "@a.b", ""])(
    "refuses '%s'",
    (scope) => {
      expect(() => {
        assertScope(scope);
      }).toThrow("is not an npm scope");
    },
  );
});
