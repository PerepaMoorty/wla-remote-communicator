import { mkdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { dataFolders, loadConfig, openVault, stayConnected, type AgentHandlers, type Connection, type LaptopStatus, type RunRequest } from "@wla/shared";
import { runRequest } from "./agent.ts";
import { openIndex } from "./indexer.ts";
import type { Control } from "./job-files.ts";
import { startWorker } from "./worker.ts";

const folders = dataFolders();
const config = loadConfig(folders.config);
mkdirSync(folders.agent, { recursive: true });
const worker = startWorker({ python: process.env.WLA_PYTHON ?? join(folders.agent, "python", "Scripts", "python.exe"), modelFolder: process.env.WLA_MODELS ?? join(folders.agent, "models") });
const index = openIndex({ file: join(folders.agent, "index.db"), config, worker });

let connection: Connection | undefined;
const control = new Proxy({}, {
  get: (_, method) => (params: unknown) => (connection ? connection.call(String(method), params) : Promise.reject(new Error("control is not running"))),
}) as Control;
const running = new Map<string, AbortController>();

const handlers: { [K in keyof AgentHandlers]: (p: Parameters<AgentHandlers[K]>[0]) => unknown } = {
  async run(request: RunRequest) {
    const abort = new AbortController();
    running.set(request.requestId, abort);
    try {
      await scan(); // files saved a moment ago must be found, and newly secured ones forgotten
      return await runRequest({ config, folders, control, index, worker, token: claudeToken() }, request, abort);
    } finally {
      running.delete(request.requestId);
    }
  },
  abort: ({ requestId }) => running.get(requestId)?.abort(),
  transcribe: ({ audio }) => worker.transcribe(Buffer.from(audio, "base64")),
};

/** The Claude sign-in of the agent's own account, stored encrypted by save-token.ts. Without it, Claude Code's own sign-in is used. */
function claudeToken(): string | undefined {
  try {
    return openVault(folders.agent).decrypt(readFileSync(join(folders.agent, "claude-token"))).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

let scanning: Promise<unknown> | null = null;
const scan = () => (scanning ??= index.scanNames().finally(() => (scanning = null)));

/** The first full index waits until the laptop is plugged in and not busy. Later only changed files are read. */
async function quietEnough(): Promise<boolean> {
  const { bavail, bsize } = statfsSync(folders.agent);
  if (bavail * bsize < 2 * 1024 ** 3) return false; // indexing stops first when the disk is nearly full
  const { left } = index.db.prepare("SELECT count(*) AS left FROM files WHERE tries > 0").get() as { left: number };
  if (left < 200) return true;
  const status = (await control.status().catch(() => null)) as LaptopStatus | null; // null: nobody is signed in
  return !status || ((!status.battery || status.battery.charging) && status.cpuPercent < 50);
}

async function keepIndexed(): Promise<never> {
  for (;;) {
    let wait = 5 * 60_000;
    try {
      await scan();
      while (!running.size && (await quietEnough())) {
        const { done, left } = await index.indexContents({ shouldPause: () => running.size > 0, limit: 50 });
        if (!done || !left) break;
      }
    } catch (error) {
      console.log(`indexing: ${(error as Error).message}`);
      wait = 30_000;
    }
    await new Promise((done) => setTimeout(done, wait));
  }
}

void stayConnected({
  role: "agent", keys: folders.keys, handlers, log: console.log,
  onConnect: (live) => void (connection = live),
}).catch((error) => { throw error; });
void keepIndexed();
