// Run at the laptop to accept requests again after "#ai stop": node packages/control/src/allow-requests.ts
import { rmSync } from "node:fs";
import { join } from "node:path";
import { dataFolders } from "@wla/shared";

rmSync(join(dataFolders().control, "stopped"), { force: true });
console.log("Requests are accepted again.");
