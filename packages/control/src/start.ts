import { join } from "node:path";
import { createKeys, listen, openVault, type Config, type Connection, type DesktopCalls, type Folders, type Handlers, type Incoming, type PipeServer } from "@wla/shared";
import { agentCalls } from "./agent-calls.ts";
import { Control, type Links } from "./control.ts";
import { openDatabase } from "./database.ts";
import { openGmail } from "./gmail.ts";
import { countUse, getPattern, patternKinds, savePattern } from "./patterns.ts";
import { permissionProblem } from "./permission-check.ts";

/** Starts control: opens the database, repairs what a crash left behind, and waits for the other processes. */
export async function startControl(options: { folders: Folders; config: Config; gmailRootUrl?: string }) {
  const { folders, config } = options;
  createKeys(folders.keys);
  const db = openDatabase(folders.control);
  const vault = openVault(folders.control);
  const gmail = openGmail({ folder: folders.control, vault, db, accounts: config.gmailAccounts, rootUrl: options.gmailRootUrl });
  const patterns = {
    get: (account: string, kind: string) => getPattern(db, account, kind),
    save: (account: string, kind: string, notes: string) => savePattern(db, account, kind, notes),
    kinds: (account: string) => patternKinds(db, account),
    countUse: (account: string, kind: string) => countUse(db, account, kind),
  };

  let server: PipeServer | undefined;
  /** Lets `link.method(params)` call the process on the other end of the pipe. */
  const calls = (connection: Connection | undefined): any =>
    connection && new Proxy({}, { get: (_, method) => (params: unknown) => connection.call(String(method), params) });
  let whatsappOnline = false;
  const links: Links = {
    bridge: () => (whatsappOnline ? calls(server?.get("bridge")) : undefined),
    agent: () => calls(server?.get("agent")),
    runner: (internet) => calls(server?.get(internet ? "runner-net" : "runner")),
    desktop: () => calls(server?.get("desktop")),
  };

  const control = new Control({ db, config, folders, links, vault, problem: (since) => permissionProblem(folders, since) });
  await control.tools.addStarterTools(join(import.meta.dirname, "..", "..", "..", "starter-tools"));
  control.recover();

  const bridgeCalls: Handlers = {
    incoming: (message: Incoming) => control.receive(message),
    backlogFinished: () => control.backlogFinished(),
    online({ connected }: { connected: boolean }) {
      whatsappOnline = connected;
      control.bridgeOnline(connected);
      if (!connected) void links.desktop()?.notify({ title: "Laptop agent", text: "WhatsApp is not connected. If it does not come back, pair it again." }).catch(() => {});
    },
  };
  const desktopCalls: Handlers = { commandEnded: (end: Parameters<DesktopCalls["commandEnded"]>[0]) => control.commandEnded(end) };
  const fromAgent = agentCalls(control, links, gmail, patterns);

  server = await listen({
    keys: folders.keys,
    // Only the bridge may bring in messages, only the agent may ask for actions, and desktop may only say that a command ended
    handlers: (role) => (role === "bridge" ? bridgeCalls : role === "agent" ? fromAgent : role === "desktop" ? desktopCalls : {}),
    onConnect: (role) => {
      console.log(`${role} connected`);
      if (role === "agent") control.pump();
      if (role === "desktop") void control.desktopBack();
    },
    onDisconnect: (role) => {
      console.log(`${role} disconnected`);
      if (role === "agent") control.agentGone();
      if (role === "bridge") bridgeCalls.online!({ connected: false });
    },
    onRefused: (reason) => control.log.write({ event: "blocked", tool: "connection", detail: { reason } }),
  });
  const timer = setInterval(() => control.tick(), 1_000);
  console.log(control.stopped ? "control is running, but stopped by &ai stop" : "control is running");
  const stop = async () => {
    clearInterval(timer);
    await server!.close();
    db.close();
  };
  return { control, stop };
}
