import { main } from "./main.ts";
import { silenceKnownWarnings } from "./warnings.ts";

silenceKnownWarnings();
process.exitCode = await main(process.argv.slice(2));
