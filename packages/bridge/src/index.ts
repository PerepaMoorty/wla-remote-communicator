import { dataFolders, loadConfig } from "@wla/shared";
import { startBridge } from "./bridge.ts";
import { openSession } from "./session.ts";
import { openStore } from "./store.ts";

const PAIR_AGAIN = 3; // exit code that means I have to act in person

const log = (text: string) => console.log(`bridge: ${text}`);
const folders = dataFolders();
const { marker } = loadConfig(folders.config);
const store = openStore(folders.bridge);
const session = openSession(store);

if (!session.linked()) {
  log("WhatsApp is not linked yet. Run: node packages/bridge/src/pair.ts");
  process.exit(PAIR_AGAIN);
}
startBridge({ folders, marker, store, session, log, onStopped: () => process.exit(PAIR_AGAIN) });
