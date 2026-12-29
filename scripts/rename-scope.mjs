import path from "node:path";
import { renameScope } from "./rename-scope-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const [scope, ...rest] = process.argv.slice(2);

if (scope === undefined || rest.length > 0) {
  process.stderr.write("usage: node scripts/rename-scope.mjs <@scope>\n");
  process.exit(2);
}

try {
  const { from, to, changed, reports } = await renameScope(root, scope);
  process.stdout.write(
    `${from} is now ${to} in ${String(changed.length)} files, ${String(reports.length)} api reports renamed\n` +
      "next: pnpm install, pnpm run verify, pnpm run api:check\n",
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
