import { dataFolders, loadConfig, stayConnected } from "@wla/shared";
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

const handlers: AsyncDesktop = { ...windowsHandlers(config), ...files.handlers };
await stayConnected({ role: "desktop", keys: folders.keys, handlers, log: (message) => console.log(`desktop: ${message}`) });
