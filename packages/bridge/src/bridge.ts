import { DisconnectReason, extractMessageContent, type makeWASocket } from "baileys";
import { stayConnected, type Folders, type Outgoing } from "@wla/shared";
import { makeDelivery } from "./delivery.ts";
import { readMessage } from "./filter.ts";
import { makeSender } from "./send.ts";
import type { Session } from "./session.ts";
import { openSpool } from "./spool.ts";
import type { Store } from "./store.ts";
import { downloadVoice, startWhatsApp } from "./whatsapp.ts";

/** Joins the parts: WhatsApp -> filter -> spool -> control, and control -> sender -> WhatsApp. */
export function startBridge(options: {
  folders: Pick<Folders, "keys" | "outbox">;
  marker: string;
  store: Store;
  session: Session;
  log: (text: string) => void;
  /** WhatsApp ended the link. Control has been told, if it was running. */
  onStopped: () => void;
  pipe?: string;
  makeSocket?: typeof makeWASocket;
  signal?: AbortSignal;
}) {
  const { folders, marker, store, session, log } = options;
  const spool = openSpool(store);
  const delivery = makeDelivery({ spool, download: downloadVoice, log });

  const whatsapp = startWhatsApp(session, {
    message(message) {
      const accepted = readMessage(message, session.state.creds.me, marker);
      if (!accepted) return;
      const sound = accepted.kind === "voice" ? extractMessageContent(message.message)?.audioMessage : null;
      spool.add(message.key.id!, { message: accepted, ...(sound ? { voice: { url: sound.url, directPath: sound.directPath, mediaKey: sound.mediaKey } } : {}) });
      void delivery.run();
    },
    online(connected) {
      log(connected ? "connected to WhatsApp" : "connection to WhatsApp lost");
      void delivery.setOnline(connected);
    },
    backlogFinished: delivery.backlogFinished,
    notLinked: () => log("WhatsApp asks for pairing again"),
    async stopped(code) {
      // "Replaced" means that another program used the same session; the link itself still works
      if (code !== DisconnectReason.connectionReplaced) session.markEnded();
      log(`WhatsApp ended the link (code ${code}). Pair again at the laptop: node packages/bridge/src/pair.ts`);
      await Promise.race([delivery.setOnline(false), new Promise((done) => setTimeout(done, 2_000))]);
      options.onStopped();
    },
  }, options.makeSocket);

  const send = makeSender(whatsapp.live, folders.outbox);
  void stayConnected({
    role: "bridge", keys: folders.keys, pipe: options.pipe, signal: options.signal, log,
    handlers: { send: (message: Outgoing) => send(message) },
    onConnect: delivery.controlConnected,
  });
}
