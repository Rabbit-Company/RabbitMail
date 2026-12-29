import { join } from "node:path";
import { supervise } from "./cluster/supervisor.ts";

await supervise([process.execPath, ...process.execArgv, join(import.meta.dir, "index.ts"), ...process.argv.slice(2)]);
