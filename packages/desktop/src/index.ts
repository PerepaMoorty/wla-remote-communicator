import { dataFolders, loadConfig, stayConnected, type Connection } from "@wla/shared";
import { commandHandlers } from "./commands.ts";
import { fileHandlers } from "./files.ts";
import { windowsHandlers, type AsyncDesktop } from "./windows.ts";

const folders = dataFolders();
const config = loadConfig(folders.config);
const files = fileHandlers(config, folders);

function cleanUp(): void {
  try {
    files.deleteOldBackups();
  } catch (error) {
    console.error("Could not delete old backups:", (error as NodeJS.ErrnoException).code);
  }
}

await files.finishInterrupted();
cleanUp();
setInterval(cleanUp, 24 * 60 * 60 * 1000);

const ALONE_MS = 60_000;
let control: Connection | undefined;
let alone: NodeJS.Timeout | undefined;
const windows = windowsHandlers(config);
const commands = commandHandlers({
  folders,
  close: windows.close,
  // If control is away, it asks which command is on when it is back
  onEnded: (end) => void control?.call("commandEnded", end).catch(() => {}),
});
await commands.restore().catch((error) => console.error("Could not put the volume back:", (error as Error).message));

function connected(connection: Connection): void {
  control = connection;
  clearTimeout(alone);
  // Without control, my "off" cannot arrive. So a command does not stay on without it
  void connection.closed.then(() => (alone = setTimeout(() => void commands.handlers.endCommand(), ALONE_MS)));
}

const handlers: AsyncDesktop = { ...windows, ...files.handlers, ...commands.handlers };
await stayConnected({ role: "desktop", keys: folders.keys, handlers, onConnect: connected, log: (message) => console.log(`desktop: ${message}`) });
