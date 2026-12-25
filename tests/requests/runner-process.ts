// The real runner, but with the packages and LibreOffice that all tests share. Containers do not follow links to them.
import { join } from "node:path";
import { dataFolders, stayConnected } from "@wla/shared";
import { createRunner } from "../../packages/runner/src/runner.ts";

const net = process.argv.includes("--net");
const cache = join(import.meta.dirname, "..", "..", "node_modules", ".cache");
const { keys, jobs } = dataFolders();
await stayConnected({ role: net ? "runner-net" : "runner", keys, handlers: createRunner({ root: cache, jobs, packages: join(cache, "wla-packages") }, net) });
