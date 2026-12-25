import assert from "node:assert/strict";
import test from "node:test";
import { proto, type WAMessage } from "baileys";
import { AGENT_ID_PREFIX } from "@wla/shared";
import { readMessage } from "../../packages/bridge/src/filter.ts";
import { isMe, mySelfChat, onlyMyChat } from "../../packages/bridge/src/self-chat.ts";

const me = { id: "15550001111:7@s.whatsapp.net", lid: "99887766:7@lid" };
const SENT = 1_766_600_000;
const ours = `${AGENT_ID_PREFIX}A1B2C3D4E5F6`;
const { Type } = proto.Message.ProtocolMessage;

/** Encodes and decodes the message, so the filter sees the same objects as with a real one. */
const make = (message: proto.IMessage | null, key: proto.IMessageKey = {}) =>
  proto.WebMessageInfo.decode(proto.WebMessageInfo.encode({
    key: { id: "A1", fromMe: true, remoteJid: "99887766@lid", ...key }, message, messageTimestamp: SENT,
  }).finish()) as WAMessage;
const read = (message: proto.IMessage | null, key?: proto.IMessageKey) => readMessage(make(message, key), me, "#ai");
const reply = (text: string, stanzaId: string): proto.IMessage => ({ extendedTextMessage: { text, contextInfo: { stanzaId } } });

test("accepts marked text however the marker is written, and passes it without the marker", () => {
  for (const text of ["#ai find it", "#AI find it", "# ai find it", "#ai: find it"]) {
    assert.deepEqual(read({ conversation: text }), { kind: "text", id: "A1", sentAt: SENT * 1000, text: "find it", marked: true, replyTo: null });
  }
  assert.equal((read({ conversation: "#ai" }) as { text: string }).text, "");
  // Another token from the configuration, and the old one no longer counts
  const token = (conversation: string) => readMessage(make({ conversation }), me, "&ai");
  assert.equal(token("&ai find it")?.kind, "text");
  assert.equal(token("#ai find it"), null);
  assert.equal(readMessage(make({ conversation: "#bot hi" }), me, "#bot")?.kind, "text");
  const long = `#ai ${"a long paragraph\n".repeat(500)}end`;
  assert.equal((read({ extendedTextMessage: { text: long } }) as { text: string }).text, long.slice(4));
  assert.equal(read({ ephemeralMessage: { message: { conversation: "#ai hi" } } })?.kind, "text", "disappearing message");
});

test("accepts either form of my own ID", () => {
  for (const remoteJid of ["15550001111@s.whatsapp.net", "99887766@lid", "99887766:7@lid"]) assert.ok(read({ conversation: "#ai hi" }, { remoteJid }));
});

test("ignores text that is neither marked nor a reply to the agent", () => {
  assert.equal(read({ conversation: "make it shorter" }), null);
  assert.equal(read({ conversation: "buy milk #ai" }), null);
  assert.equal(read({ conversation: "#aid kit" }), null);
  assert.equal(read(reply("yes", "MY-OWN-NOTE")), null);
});

test("accepts a reply to the agent, marked or not", () => {
  assert.deepEqual(read(reply("no, the other one", ours)), { kind: "text", id: "A1", sentAt: SENT * 1000, text: "no, the other one", marked: false, replyTo: ours });
  const marked = read(reply("#ai stop", ours));
  assert.ok(marked?.kind === "text" && marked.marked && marked.text === "stop" && marked.replyTo === ours);
  const toMyNote = read(reply("#ai hi", "MY-OWN-NOTE"));
  assert.ok(toMyNote?.kind === "text" && toMyNote.replyTo === null);
});

test("ignores the agent's own messages", () => {
  assert.equal(read({ conversation: "#ai loop" }, { id: ours }), null);
  assert.equal(read(reply("[Agent] Done.", ours)), null);
  assert.equal(read({ documentMessage: { caption: "#ai x" } }, { id: ours }), null);
});

test("passes every voice note, with replyTo only for a reply to the agent", () => {
  const voice = (stanzaId?: string): proto.IMessage => ({ audioMessage: { ptt: true, ...(stanzaId ? { contextInfo: { stanzaId } } : {}) } });
  assert.deepEqual(read(voice()), { kind: "voice", id: "A1", sentAt: SENT * 1000, audio: "", replyTo: null });
  assert.deepEqual(read(voice(ours)), { kind: "voice", id: "A1", sentAt: SENT * 1000, audio: "", replyTo: ours });
  assert.deepEqual(read(voice("MY-OWN-NOTE")), { kind: "voice", id: "A1", sentAt: SENT * 1000, audio: "", replyTo: null });
  assert.equal(read({ audioMessage: { ptt: false } }), null, "a music file is not a voice note");
});

test("reports a photo or file only if it is marked or a reply to the agent", () => {
  assert.equal(read({ imageMessage: { caption: "#ai what is this" } })?.kind, "attachment");
  assert.equal(read({ documentWithCaptionMessage: { message: { documentMessage: { caption: "#ai convert this" } } } })?.kind, "attachment");
  assert.deepEqual(read({ documentMessage: { contextInfo: { stanzaId: ours } } }), { kind: "attachment", id: "A1", sentAt: SENT * 1000, replyTo: ours });
  assert.equal(read({ imageMessage: { caption: "holiday" } }), null);
  assert.equal(read({ stickerMessage: {} }), null);
  assert.equal(read({ reactionMessage: { text: "ok", key: { id: ours } } }), null);
});

test("turns edits and deletions into their own kinds and skips other housekeeping", () => {
  const edit = { type: Type.MESSAGE_EDIT, key: { id: "B2" }, editedMessage: { conversation: "#ai new" } };
  assert.deepEqual(read({ protocolMessage: edit }), { kind: "edited", id: "B2" });
  assert.deepEqual(read({ editedMessage: { message: { protocolMessage: edit } } }), { kind: "edited", id: "B2" });
  assert.deepEqual(read({ secretEncryptedMessage: { targetMessageKey: { id: "B2" }, secretEncType: proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT } }), { kind: "edited", id: "B2" });
  assert.deepEqual(read({ protocolMessage: { type: Type.REVOKE, key: { id: "B2" } } }), { kind: "deleted", id: "B2" });
  for (const type of [Type.APP_STATE_SYNC_KEY_SHARE, Type.HISTORY_SYNC_NOTIFICATION, Type.EPHEMERAL_SETTING]) {
    assert.equal(read({ protocolMessage: { type } }), null);
  }
  assert.equal(read({ protocolMessage: {} }), null);
  assert.equal(read(null), null, "a message that could not be decrypted");
});

const OTHERS = [
  "15552223333@s.whatsapp.net", "11112222@lid", "123-456@g.us", "status@broadcast", "1@newsletter", "13135550002@bot", "",
  "15550001111@g.us", "99887766@g.us", "15550001111@lid", "99887766@s.whatsapp.net", "15550001111@broadcast", "15550001111@hosted",
];

test("ignores every other chat, also when its number equals mine", () => {
  for (const remoteJid of OTHERS) {
    assert.equal(read({ conversation: "#ai hi" }, { remoteJid }), null, remoteJid);
    assert.equal(read({ audioMessage: { ptt: true } }, { remoteJid }), null, remoteJid);
    assert.equal(onlyMyChat(() => me).shouldIgnoreJid(remoteJid), true, remoteJid);
  }
  assert.equal(read({ conversation: "#ai hi" }, { fromMe: false }), null);
});

test("ignores everything while my own ID is unknown", () => {
  assert.equal(readMessage(make({ conversation: "#ai hi" }), undefined, "#ai"), null);
  assert.equal(onlyMyChat(() => undefined).shouldIgnoreJid(me.id), true);
  assert.equal(isMe(undefined, me), false);
  assert.equal(isMe("", { id: "" }), false);
  assert.equal(isMe("99887766@lid", { id: me.id }), false);
});

test("the destination is my own chat without the device number", () => {
  assert.equal(mySelfChat(me), "99887766@lid");
  assert.equal(mySelfChat({ id: me.id }), "15550001111@s.whatsapp.net");
  assert.equal(onlyMyChat(() => me).shouldSyncHistoryMessage(), false);
});
