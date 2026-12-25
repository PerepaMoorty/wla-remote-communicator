import { createHash } from "node:crypto";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { generateWAMessage, type AnyMessageContent, type BinaryNode, type ConnectionState, type WAMediaUploadFunction, type WASocket } from "baileys";
import { AGENT_ID_PREFIX, isInside, realPath, REPLY_PREFIX, ShownError, type Outgoing } from "@wla/shared";
import { mySelfChat } from "./self-chat.ts";

const MAX_BYTES = 2 * 1024 ** 3; // WhatsApp's limit for a document (FR-10)
const ACK_TIMEOUT_MS = 60_000;

// The phone uses this to choose the app that opens the file
const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  mp4: "video/mp4", mp3: "audio/mpeg",
};

/** The parts of the WhatsApp connection that sending needs. */
export type SendingSocket = Pick<WASocket, "user" | "ev" | "ws" | "relayMessage" | "waUploadToServer">;

const withPrefix = (text: string) => (text.startsWith(REPLY_PREFIX) ? text : `${REPLY_PREFIX} ${text}`);

/** Handles `send` from control. The destination is always my self-chat; nothing in the request can change it. */
export function makeSender(socket: () => SendingSocket | null, outbox: string, ackTimeoutMs = ACK_TIMEOUT_MS) {
  const sent = new Map<string, Promise<void>>();

  return (message: Outgoing): Promise<void> => {
    const earlier = sent.get(message.id);
    if (earlier) return earlier;
    const sending = send(message);
    sent.set(message.id, sending);
    sending.catch(() => sent.delete(message.id)); // it may be asked for again, with the same ID
    return sending;
  };

  async function send({ id, text, file, quote }: Outgoing): Promise<void> {
    // Without the prefix, the agent would read its own message as one from me
    if (!id.startsWith(AGENT_ID_PREFIX)) throw new Error("The message ID was not made by control");
    if (!file && !text) throw new Error("There is nothing to send");
    const live = socket();
    if (!live?.user) throw new Error("WhatsApp is not connected");
    const chat = mySelfChat(live.user);

    const make = (content: AnyMessageContent, upload: WAMediaUploadFunction) =>
      generateWAMessage(chat, content, {
        userJid: live.user!.id, messageId: id, upload,
        ...(quote ? { quoted: { key: { remoteJid: chat, fromMe: true, id: quote.id }, message: { conversation: quote.text } } } : {}),
      });
    const { message } = file
      ? await withCheckedFile(file, outbox, live.waUploadToServer, (stream, upload) => {
          const mimetype = MIME_TYPES[extname(file.name).slice(1).toLowerCase()] ?? "application/octet-stream";
          const caption = text ? { caption: withPrefix(text) } : {};
          return make(file.as === "photo" ? { image: { stream }, mimetype, ...caption } : { document: { stream }, fileName: basename(file.name), mimetype, ...caption }, upload);
        })
      : await make({ text: withPrefix(text!) }, live.waUploadToServer);

    await relayAndConfirm(live, chat, id, message!, ackTimeoutMs);
  }
}

/**
 * Opens a file from the outbox and lets `use` read it once. The hash is taken from the same bytes that are being
 * encrypted, and nothing is uploaded unless it matches, so the file cannot be swapped between the check and the send.
 * Reading in pieces keeps a 2 GB file out of memory.
 */
async function withCheckedFile<T>(
  file: NonNullable<Outgoing["file"]>,
  outbox: string,
  uploadToServer: WAMediaUploadFunction,
  use: (stream: Readable, upload: WAMediaUploadFunction) => Promise<T>,
): Promise<T> {
  const path = realPath(file.path);
  if (!isInside(path, realPath(outbox))) throw new ShownError("The file is not in the outbox");
  const handle = await open(path);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ShownError("This is not a file");
    if (info.size >= MAX_BYTES) throw new ShownError("The file is larger than WhatsApp's 2 GB limit");

    const hash = createHash("sha256");
    async function* pieces() {
      for await (const piece of handle.createReadStream({ autoClose: false })) {
        hash.update(piece);
        yield piece;
      }
    }
    return await use(Readable.from(pieces()), (encryptedFile, options) => {
      if (hash.digest("hex") !== file.sha256) throw new ShownError("The file changed after it was checked");
      return uploadToServer(encryptedFile, options);
    });
  } finally {
    await handle.close();
  }
}

/** Sends and waits until WhatsApp's server confirms the ID. relayMessage alone returns once the bytes have left the laptop. */
async function relayAndConfirm(socket: SendingSocket, chat: string, id: string, message: Parameters<WASocket["relayMessage"]>[1], ackTimeoutMs: number): Promise<void> {
  const lost = new AbortController();
  const onUpdate = ({ connection }: Partial<ConnectionState>) => {
    if (connection === "close") lost.abort();
  };
  socket.ev.on("connection.update", onUpdate);
  try {
    const signal = AbortSignal.any([lost.signal, AbortSignal.timeout(ackTimeoutMs)]);
    const confirmed = once(socket.ws, `CB:ack,id:${id}`, { signal }).catch(() => {
      if (lost.signal.aborted) throw new Error("The connection was lost before WhatsApp confirmed the message");
      // Still connected, but no answer. Sending again and again would fill my chat, so this counts as sent.
      console.log("bridge: WhatsApp did not confirm a message");
      return [];
    });
    const [[ack]] = (await Promise.all([confirmed, socket.relayMessage(chat, message, { messageId: id })])) as [[BinaryNode?], string];
    if (ack?.attrs.error) throw new Error(`WhatsApp refused the message (code ${ack.attrs.error})`);
  } finally {
    socket.ev.off("connection.update", onUpdate);
    lost.abort();
  }
}
