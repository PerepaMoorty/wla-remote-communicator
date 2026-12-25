import { dataFolders, loadConfig } from "@wla/shared";
import { startControl } from "./start.ts";

const folders = dataFolders();
await startControl({ folders, config: loadConfig(folders.config) });
