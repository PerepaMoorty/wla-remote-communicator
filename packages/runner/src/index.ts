import { dataFolders, stayConnected } from "@wla/shared";
import { createRunner } from "./runner.ts";

// The second copy, started with --net under an account that may use the internet, runs only approved jobs
const role = process.argv.includes("--net") ? "runner-net" : "runner";
const folders = dataFolders();
const runner = createRunner(folders, role === "runner-net");
const log = (message: string) => console.log(`${new Date().toISOString()} ${role}: ${message}`);

await stayConnected({
  role,
  keys: folders.keys,
  handlers: runner,
  log,
  // Nobody is left to receive the results, or to stop the jobs
  onConnect: (connection) => void connection.closed.then(() => runner.kill({})),
});
