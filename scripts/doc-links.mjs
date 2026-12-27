import path from "node:path";
import { checkDocLinks } from "./doc-links-lib.mjs";

const root = path.resolve(import.meta.dirname, "..");
const { paths, broken } = checkDocLinks(root);

process.stdout.write(
  `${String(paths.length)} paths checked, ${String(broken.length)} lead to nothing\n`,
);
for (const { file, line, target } of broken) {
  process.stderr.write(`${file}:${String(line)} ${target}\n`);
}
process.exitCode = broken.length === 0 ? 0 : 1;
