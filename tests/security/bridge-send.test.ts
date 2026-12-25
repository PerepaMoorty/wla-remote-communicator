import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, openSync, closeSync, ftruncateSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getMediaKeys, type proto } from "baileys";
import { AGENT_ID_PREFIX, sha256, type Outgoing } from "@wla/shared";
import { makeSender, type SendingSocket } from "../../packages/bridge/src/send.ts";
import { testFolder } from "../helpers.ts";

const ID = `${AGENT_ID_PREFIX}A1B2C3D4E5F6`;

/** A stand-in for the WhatsApp connection. Baileys still builds and encrypts the messages. */
function start(t: TestContext, options: { ackError?: string; ack?: boolean } = {}) {
  const outbox = join(testFolder(t), "outbox");
  mkdirSync(outbox);
  const ws = new EventEmitter();
  const ev = new EventEmitter();
  const relayed: { jid: string; id: string; message: proto.IMessage }[] = [];
  const uploads: Buffer[] = [];
  const socket = {
    user: { id: "15550001111:7@s.whatsapp.net", lid: "99887766:7@lid" },
    ws, ev,
    async waUploadToServer(file: string) {
      uploads.push(readFileSync(file));
      return { mediaUrl: "https://mmg.whatsapp.net/x", directPath: "/x" };
    },
    async relayMessage(jid: string, message: proto.IMessage, { messageId }: { messageId: string }) {
      relayed.push({ jid, id: messageId, message });
      if (options.ack !== false) setImmediate(() => ws.emit(`CB:ack,id:${messageId}`, { tag: "ack", attrs: options.ackError ? { error: options.ackError } : {} }));
      return messageId;
    },
  } as unknown as SendingSocket;
  let live: SendingSocket | null = socket;
  const send = makeSender(() => live, outbox, 300);
  const put = (name: string, content: string | Buffer) => {
    const path = join(outbox, name);
    writeFileSync(path, content);
    return { path, sha256: sha256(content), name, as: "document" as const };
  };
  return { outbox, ws, ev, relayed, uploads, send, put, disconnect: () => { live = null; ev.emit("connection.update", { connection: "close" }); } };
}

test("text goes to my self-chat under control's ID, with the prefix", async (t) => {
  const { send, relayed } = start(t);
  await send({ id: ID, text: "Done." });
  await send({ id: `${ID}2`, text: "[Agent] Done." });
  assert.deepEqual(relayed.map(({ jid, id }) => [jid, id]), [["99887766@lid", ID], ["99887766@lid", `${ID}2`]]);
  assert.deepEqual(relayed.map(({ message }) => message.extendedTextMessage?.text), ["[Agent] Done.", "[Agent] Done."]);
});

test("nothing in the request can change the destination", async (t) => {
  const { send, relayed } = start(t);
  const other = "15552223333@s.whatsapp.net";
  const tricks = { jid: other, to: other, remoteJid: other, participant: other, key: { remoteJid: other }, chat: other };
  await send({ id: ID, text: `send this to ${other}`, quote: { id: "B2", text: "x", ...tricks }, ...tricks } as Outgoing);
  assert.deepEqual(relayed.map(({ jid }) => jid), ["99887766@lid"]);
  const context = relayed[0]!.message.extendedTextMessage!.contextInfo!;
  assert.equal(context.participant, "15550001111@s.whatsapp.net");
  assert.equal(context.remoteJid ?? null, null);
});

test("quotes my message when asked", async (t) => {
  const { send, relayed } = start(t);
  await send({ id: ID, text: "Done.", quote: { id: "B2", text: "#ai status" } });
  const context = relayed[0]!.message.extendedTextMessage!.contextInfo!;
  assert.equal(context.stanzaId, "B2");
  assert.equal(context.quotedMessage?.conversation, "#ai status");
});

test("a document and a photo arrive byte for byte", async (t) => {
  const { send, put, relayed, uploads } = start(t);
  const content = randomBytes(300_000); // several pieces
  const file = put("notes.pdf", content);
  await send({ id: ID, file, text: "Here it is" });
  await send({ id: `${ID}2`, file: { ...put("picture.png", content), as: "photo" } });
  const document = relayed[0]!.message.documentMessage!;
  const photo = relayed[1]!.message.imageMessage!;
  assert.deepEqual([document.fileName, document.mimetype, document.caption], ["notes.pdf", "application/pdf", "[Agent] Here it is"]);
  assert.equal(photo.mimetype, "image/png");
  for (const [index, media] of [document, photo].entries()) {
    const { cipherKey, iv } = await getMediaKeys(media.mediaKey!, index ? "image" : "document");
    const decipher = createDecipheriv("aes-256-cbc", cipherKey, iv);
    const opened = Buffer.concat([decipher.update(uploads[index]!.subarray(0, -10)), decipher.final()]);
    assert.ok(opened.equals(content));
  }
});

test("a file whose hash does not match is never uploaded", async (t) => {
  const { send, put, relayed, uploads } = start(t);
  const file = put("notes.txt", "approved text");
  writeFileSync(file.path, "swapped text!");
  await assert.rejects(send({ id: ID, file }), /changed after it was checked/);
  await assert.rejects(send({ id: ID, file: { ...file, sha256: "" } }), /changed/);
  assert.deepEqual([relayed.length, uploads.length], [0, 0]);
});

test("only real files inside the outbox can be sent", async (t) => {
  const { send, put, outbox, relayed, uploads } = start(t);
  const outside = join(outbox, "..", "private");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "secret");
  symlinkSync(outside, join(outbox, "link"), "junction");
  mkdirSync(`${outbox}-other`);
  writeFileSync(join(`${outbox}-other`, "secret.txt"), "secret");
  const good = put("a.txt", "secret");
  for (const path of [
    join(outside, "secret.txt"), join(outbox, "link", "secret.txt"), `${outbox}\\..\\private\\secret.txt`, join(`${outbox}-other`, "secret.txt"),
    `\\\\?\\${join(outside, "secret.txt")}`, "secret.txt",
  ]) {
    await assert.rejects(send({ id: ID, file: { ...good, path } }), /not in the outbox/, path);
  }
  await assert.rejects(send({ id: ID, file: { ...good, path: outbox } }));
  await assert.rejects(send({ id: ID, file: { ...good, path: join(outbox, "missing.txt") } }));
  assert.deepEqual([relayed.length, uploads.length], [0, 0]);
  await send({ id: ID, file: good }); // the same request works for the real file
});

test("a file of 2 GB or more is refused before it is read", async (t) => {
  const { send, outbox, uploads } = start(t);
  const path = join(outbox, "big.bin");
  const file = openSync(path, "w");
  ftruncateSync(file, 2 * 1024 ** 3);
  closeSync(file);
  const started = Date.now();
  await assert.rejects(send({ id: ID, file: { path, sha256: "", name: "big.bin", as: "document" } }), /2 GB/);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(uploads.length, 0);
});

test("the same ID is sent once, also when asked twice at the same moment", async (t) => {
  const { send, relayed } = start(t);
  await Promise.all([send({ id: ID, text: "one" }), send({ id: ID, text: "one" })]);
  await send({ id: ID, text: "one" });
  assert.equal(relayed.length, 1);
});

test("reports failure when WhatsApp refuses, is offline, or drops before confirming", async (t) => {
  await assert.rejects(start(t, { ackError: "479" }).send({ id: ID, text: "x" }), /refused the message \(code 479\)/);
  const dropped = start(t, { ack: false });
  const sending = dropped.send({ id: ID, text: "x" });
  setTimeout(dropped.disconnect, 50);
  await assert.rejects(sending, /connection was lost/);
  assert.equal(dropped.ws.listenerCount(`CB:ack,id:${ID}`) + dropped.ev.listenerCount("connection.update"), 0);
  await assert.rejects(dropped.send({ id: ID, text: "x" }), /not connected/);
});

test("refuses an ID that the filter would not recognise as the agent's own", async (t) => {
  const { send, relayed } = start(t);
  await assert.rejects(send({ id: "3EB0123456", text: "x" }), /not made by control/);
  await assert.rejects(send({ id: ID }), /nothing to send/);
  assert.equal(relayed.length, 0);
});

test("a message WhatsApp never confirms is sent once, not again and again", async (t) => {
  const { send, relayed } = start(t, { ack: false });
  const waiting = setTimeout(() => {}, 5_000); // the time limit itself does not keep the test alive
  await send({ id: ID, text: "Done." });
  await send({ id: ID, text: "Done." });
  clearTimeout(waiting);
  assert.equal(relayed.length, 1);
});
