// Run once by me, at the laptop: node packages/bridge/src/pair.ts
import { createInterface } from "node:readline/promises";
import type { WASocket } from "baileys";
import { dataFolders } from "@wla/shared";
import { clearSession, openSession } from "./session.ts";
import { openStore, type Store } from "./store.ts";
import { startWhatsApp } from "./whatsapp.ts";

let store: Store;
try {
  store = openStore(dataFolders().bridge);
} catch (error) {
  console.error(`The WhatsApp session could not be opened: ${(error as Error).message}\nIf the agent is running, stop it first.`);
  process.exit(1);
}
const prompt = createInterface({ input: process.stdin, output: process.stdout });

if (openSession(store).linked()) {
  const answer = await prompt.question("WhatsApp is already linked. Forget that link and pair again? (yes/no) ");
  if (answer.trim().toLowerCase() !== "yes") process.exit(0);
}
clearSession(store); // also removes what an unfinished pairing left behind

// The number is only kept inside the encrypted session
const phone = (await prompt.question("Your WhatsApp number with country code, digits only: ")).replace(/\D/g, "");
prompt.close();

let asking: WASocket | undefined;
startWhatsApp(openSession(store), {
  async notLinked(socket) {
    if (asking === socket) return; // WhatsApp repeats this signal while it waits
    if (asking) {
      console.error("The pairing code has expired. Run this command again.");
      process.exit(1);
    }
    asking = socket;
    try {
      const code = await socket.requestPairingCode(phone);
      console.log(`Pairing code: ${code}\nOn the phone: Settings > Linked devices > Link a device > Link with phone number instead`);
    } catch (error) {
      console.error(`WhatsApp gave no pairing code: ${(error as Error).message}`);
      process.exit(1);
    }
  },
  online(connected) {
    if (!connected) return;
    console.log("Linked. The bridge can be started now.");
    setTimeout(() => process.exit(0), 3_000); // time for the last keys to be saved
  },
  message: () => {},
  backlogFinished: () => {},
  stopped(code) {
    console.error(`Pairing did not finish (code ${code}). Run this command again.`);
    process.exit(1);
  },
});
