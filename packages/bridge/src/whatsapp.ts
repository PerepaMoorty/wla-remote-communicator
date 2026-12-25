import { DisconnectReason, downloadContentFromMessage, makeWASocket, type DownloadableMessage, type WAMessage, type WASocket } from "baileys";
import { closeOtherChats, onlyMyChat } from "./self-chat.ts";
import type { Session } from "./session.ts";

/** After these, trying again cannot help: I have to act in person. */
const FINAL = new Set<number | undefined>([
  DisconnectReason.loggedOut, DisconnectReason.connectionReplaced, DisconnectReason.forbidden, DisconnectReason.multideviceMismatch,
]);
const MAX_VOICE_BYTES = 32 * 1024 * 1024;

// The library's own log could name other chats, so it is thrown away
const nothing = () => {};
const silent = { level: "silent", child: () => silent, trace: nothing, debug: nothing, info: nothing, warn: nothing, error: nothing };

/** 2, 4, 8 ... up to 60 seconds, so that a waiting request still starts within 2 minutes (QR-03). */
export const retryDelay = (failures: number) => Math.min(60_000, 1_000 * 2 ** failures);

export type WhatsAppEvents = {
  message: (message: WAMessage) => void;
  online: (connected: boolean) => void;
  /** Every message sent while the laptop was offline has been passed to `message`. */
  backlogFinished: () => void;
  stopped: (code: number | undefined) => void;
  /** WhatsApp is waiting for this device to be paired. */
  notLinked: (socket: WASocket) => void;
};

/** Connects, and connects again after every loss, until WhatsApp ends the link. */
export function startWhatsApp(session: Session, events: WhatsAppEvents, makeSocket: typeof makeWASocket = makeWASocket, quietMs = 10_000) {
  const { state, saveCreds } = session;
  const getMe = () => state.creds.me;
  let live: WASocket | null = null;
  let failures = 0;

  function connect(): void {
    const socket = makeSocket({
      auth: state,
      logger: silent,
      markOnlineOnConnect: false, // keeps notifications working on the phone
      ...onlyMyChat(getMe),
    });

    // The end marker can arrive before the last waiting messages have been decrypted, so they are counted
    const waiting = new Set<string>();
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const checkBacklog = () => {
      if (!ended || !live) return;
      clearTimeout(timer);
      const finish = () => ((ended = false), clearTimeout(timer), events.backlogFinished());
      if (waiting.size === 0) finish();
      else timer = setTimeout(finish, quietMs); // a message that cannot be decrypted never arrives
    };
    closeOtherChats(socket, getMe, ({ attrs }) => {
      if (attrs.offline !== undefined && attrs.category !== "peer" && attrs.id) waiting.add(attrs.id);
    });

    // Baileys tells WhatsApp that a message arrived and then holds it in memory, for a backlog up to 30 seconds.
    // A crash would lose it, and a later edit would overwrite it. So messages are taken before that buffer.
    const emit = socket.ev.emit;
    socket.ev.emit = (event, data) => {
      if (event === "messages.upsert") {
        try {
          for (const message of (data as { messages: WAMessage[] }).messages) {
            events.message(message);
            waiting.delete(message.key.id!);
          }
        } catch (error) {
          // The library would swallow this and the message would be lost without a trace, for example on a full disk
          process.nextTick(() => { throw error; });
        }
        checkBacklog();
      }
      return emit(event, data);
    };

    socket.ev.on("creds.update", saveCreds);
    socket.ev.on("connection.update", ({ connection, lastDisconnect, qr, receivedPendingNotifications }) => {
      if (qr) events.notLinked(socket);
      if (connection === "open") {
        failures = 0;
        live = socket;
        events.online(true);
      }
      if (receivedPendingNotifications) ended = true;
      checkBacklog();
      if (connection === "close") {
        clearTimeout(timer);
        const wasLive = live !== null;
        live = null;
        const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (FINAL.has(code)) return events.stopped(code);
        if (wasLive) events.online(false);
        setTimeout(connect, code === DisconnectReason.restartRequired ? 0 : retryDelay(++failures));
      }
    });
  }

  connect();
  return { live: () => live };
}

/** Downloads and decrypts a voice note. The library accepts only WhatsApp's own servers and checks the file's signature. */
export async function downloadVoice(voice: DownloadableMessage): Promise<Buffer> {
  // shortcut: a sound that WhatsApp has already removed is not requested from the phone again, only matters after about two weeks
  const stream = await downloadContentFromMessage(voice, "audio", { options: { signal: AbortSignal.timeout(20_000) } });
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of stream) {
    size += piece.length;
    if (size > MAX_VOICE_BYTES) throw new Error("The voice note is too long");
    pieces.push(piece);
  }
  return Buffer.concat(pieces);
}
