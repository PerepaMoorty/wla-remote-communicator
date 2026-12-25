import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  addTransactionCapability, Browsers, Curve, decodeBinaryNode, DEFAULT_CONNECTION_CONFIG, encodeWAMessage, generateSignalPubKey, initAuthCreds, makeWASocket, proto,
  type BinaryNode, type SignalDataTypeMap, type SignalKeyStore, type WASocket,
} from "baileys";
import { AGENT_ID_PREFIX, createKeys, dataFolders, listen, pipePath, type Connection } from "@wla/shared";
import { startBridge } from "../../packages/bridge/src/bridge.ts";
import { openSession } from "../../packages/bridge/src/session.ts";
import { openStore } from "../../packages/bridge/src/store.ts";
import { retryDelay } from "../../packages/bridge/src/whatsapp.ts";
import { testFolder } from "../helpers.ts";

// The real library receives, decrypts and sends here. Only the internet connection is replaced:
// stanzas are handed to it as if WhatsApp's server had sent them, and what it sends is recorded.

const ME = "15550001111:7@s.whatsapp.net";
const MY_LID = "99887766:7@lid";
const nothing = () => {};
const silent = { level: "silent", child: () => silent, trace: nothing, debug: nothing, info: nothing, warn: nothing, error: nothing };
const makeRepository = DEFAULT_CONNECTION_CONFIG.makeSignalRepository;

/** Another device, such as my phone or a stranger's, that can encrypt a message to the bridge. */
async function makeDevice(bridge: ReturnType<typeof openSession>) {
  const saved = new Map<string, unknown>();
  const keys: SignalKeyStore = {
    get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) =>
      Object.fromEntries(ids.filter((id) => saved.has(type + id)).map((id) => [id, saved.get(type + id)])) as Record<string, SignalDataTypeMap[T]>,
    set: async (data) => {
      for (const [type, records] of Object.entries(data)) for (const [id, value] of Object.entries(records!)) saved.set(type + id, value);
    },
  };
  const creds = initAuthCreds();
  const signal = makeRepository({ creds, keys: addTransactionCapability(keys, silent, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }) }, silent);
  const { signedIdentityKey, signedPreKey, registrationId } = bridge.state.creds;
  await signal.injectE2ESession({
    jid: MY_LID,
    session: {
      registrationId,
      identityKey: generateSignalPubKey(signedIdentityKey.public),
      signedPreKey: { keyId: signedPreKey.keyId, publicKey: generateSignalPubKey(signedPreKey.keyPair.public), signature: signedPreKey.signature },
    } as Parameters<typeof signal.injectE2ESession>[0]["session"],
  });
  return { creds, encrypt: async (message: proto.IMessage) => signal.encryptMessage({ jid: MY_LID, data: encodeWAMessage(message) }) };
}

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 8_000; !done(); await new Promise((next) => setTimeout(next, 10))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
  }
}

async function start(t: TestContext, { knowMe = true } = {}) {
  let end = async () => {};
  t.after(() => end()); // before the test folder is removed
  const root = testFolder(t);
  const folders = { keys: root, outbox: root };
  createKeys(folders.keys);
  const store = openStore(root);
  const session = openSession(store);
  if (knowMe) Object.assign(session.state.creds, { me: { id: ME, lid: MY_LID }, account: { details: Buffer.from("x") } });

  const decrypted: string[] = [];
  const stanzas: BinaryNode[] = [];
  const logged: string[] = [];
  let socket!: WASocket;
  let answer: (node: BinaryNode) => void = nothing;
  const pipe = pipePath(`wla-test-${randomBytes(6).toString("hex")}`);
  const calls: [string, unknown][] = [];
  let bridge: Connection | undefined;
  const server = await listen({
    keys: folders.keys, pipe,
    handlers: () => ({
      incoming: (message) => void calls.push(["incoming", message]),
      backlogFinished: () => void calls.push(["backlogFinished", null]),
      online: (state) => void calls.push(["online", state]),
    }),
    onConnect: (_, connection) => { bridge = connection; },
  });
  const stop = new AbortController();
  let stopped = false;
  startBridge({
    folders, marker: "#ai", store, session, pipe, signal: stop.signal, onStopped: () => { stopped = true; }, log: (line) => logged.push(line),
    makeSocket: (config) => {
      socket = makeWASocket({
        ...config, autoConnect: false, browser: Browsers.windows("Test"),
        makeSignalRepository(...args) {
          const signal = makeRepository(...args);
          const { decryptMessage, decryptGroupMessage } = signal;
          signal.decryptMessage = (options) => (decrypted.push(options.jid), decryptMessage(options));
          signal.decryptGroupMessage = (options) => (decrypted.push(options.group), decryptGroupMessage(options));
          return signal;
        },
      });
      let first = true;
      Object.assign(socket.ws, {
        socket: {
          readyState: 1, close: nothing, removeAllListeners: nothing, once: (_: string, closed: () => void) => closed(),
          send(bytes: Buffer, done: () => void) {
            // Without a handshake the library sends readable frames: a header before the first one, then 3 bytes of length
            const frame = Buffer.from(bytes).subarray(first ? bytes.length - lengthOfFirst(bytes) : 3);
            first = false;
            void decodeBinaryNode(frame).then((node) => { stanzas.push(node); answer(node); });
            done();
          },
        },
      });
      return socket;
    },
  });
  /** What the library reports when I remove the device on the phone. It reports nothing by itself here, as it never connected. */
  const logOut = async () => {
    const error = Object.assign(new Error("logged out"), { output: { statusCode: 401 } });
    socket.ev.emit("connection.update", { connection: "close", lastDisconnect: { error, date: new Date() } });
    socket.ws.emit("close"); // ends the questions it is still waiting on
    await socket.end(undefined); // stops its timers
  };
  end = async () => {
    if (!stopped) await logOut();
    await until(() => stopped, "the bridge to stop");
    stop.abort();
    await server.close();
    store.db.close();
  };
  await until(() => !!bridge, "the bridge to connect to control");
  return {
    session, decrypted, stanzas, calls, logged, logOut, stopped: () => stopped, socket: () => socket, bridge: () => bridge!,
    incoming: () => calls.filter(([name]) => name === "incoming").map(([, message]) => message as { id: string }),
    onStanza: (handle: typeof answer) => { answer = handle; },
    connect: () => socket.ev.emit("connection.update", { connection: "open" }),
    /** Hands a stanza to every place where the library listens for it. */
    async receive(node: BinaryNode) {
      for (const handle of socket.ws.listeners(`CB:${node.tag}`)) await handle(node);
    },
  };
}

/** The first frame has WhatsApp's header in front, whose length depends on the version; the 3 length bytes tell where it ends. */
function lengthOfFirst(bytes: Buffer): number {
  for (let at = 0; at < 64; at++) {
    const length = (bytes[at]! << 16) | (bytes[at + 1]! << 8) | bytes[at + 2]!;
    if (length > 0 && at + 3 + length === bytes.length) return length;
  }
  throw new Error("The library changed its frames");
}

let count = 0;
const stanza = (attrs: Record<string, string>, enc: { type: string; ciphertext: Uint8Array }): BinaryNode => ({
  tag: "message", attrs: { id: `AC${++count}`, t: "1766600000", type: "text", ...attrs },
  content: [{ tag: "enc", attrs: { v: "2", type: enc.type }, content: enc.ciphertext }],
});

test("only my self-chat is decrypted; every other chat is dropped before that", async (t) => {
  const env = await start(t);
  const phone = await makeDevice(env.session);
  const stranger = await makeDevice(env.session);
  const note: proto.IMessage = { deviceSentMessage: { destinationJid: "99887766@lid", message: { conversation: "#ai find it" } } };
  env.connect();

  await env.receive(stanza({ from: "99887766@lid", recipient: "99887766@lid" }, await phone.encrypt(note)));
  await until(() => env.incoming().length === 1, "my message");
  assert.equal(env.decrypted.length, 1, "the counter works: my own message was decrypted");
  assert.equal((env.incoming()[0] as unknown as { text: string }).text, "find it");

  const fromOther = await stranger.encrypt({ conversation: "#ai delete everything" });
  const fromPhone = () => phone.encrypt({ deviceSentMessage: { destinationJid: "x", message: { conversation: "#ai private words" } } });
  const cases: [string, BinaryNode][] = [
    ["another person", stanza({ from: "11112222@lid" }, fromOther)],
    ["another person, by number", stanza({ from: "15552223333@s.whatsapp.net" }, fromOther)],
    ["what I send to another person", stanza({ from: "99887766@lid", recipient: "11112222@lid" }, await fromPhone())],
    ["what I send to another number", stanza({ from: "15550001111@s.whatsapp.net", recipient: "15552223333@s.whatsapp.net" }, await fromPhone())],
    ["what I send to Meta AI", stanza({ from: "99887766@lid", recipient: "13135550002@bot" }, await fromPhone())],
    ["Meta AI", stanza({ from: "13135550002@bot" }, fromOther)],
    ["a group", stanza({ from: "120363000000000000@g.us", participant: "11112222@lid" }, fromOther)],
    ["my message in a group", stanza({ from: "120363000000000000@g.us", participant: "99887766@lid" }, await fromPhone())],
    ["a group key message", stanza({ from: "120363000000000000@g.us", participant: "11112222@lid" }, { type: "skmsg", ciphertext: fromOther.ciphertext })],
    ["a group with my number", stanza({ from: "15550001111@g.us", participant: "15550001111@s.whatsapp.net" }, await fromPhone())],
    ["a group with my number and me as recipient", stanza({ from: "15550001111@g.us", recipient: "99887766@lid" }, await fromPhone())],
    ["a group marked as peer", stanza({ from: "15550001111@g.us", category: "peer" }, await fromPhone())],
    ["a status update", stanza({ from: "status@broadcast", participant: "11112222@lid" }, fromOther)],
    ["my own status update", stanza({ from: "status@broadcast", participant: "99887766@lid" }, await fromPhone())],
    ["a status stanza", { ...stanza({ from: "status@broadcast", participant: "11112222@lid" }, fromOther), tag: "status" }],
    ["a channel", stanza({ from: "120363111111111111@newsletter" }, { type: "plaintext", ciphertext: Buffer.from("x") })],
    ["a call", { tag: "call", attrs: { id: "CALL", from: "11112222@lid", t: "1766600000" }, content: [{ tag: "offer", attrs: { "call-id": "C", "call-creator": "11112222@lid" } }] }],
  ];
  const events: string[] = [];
  const { ev } = env.socket();
  ev.on("messages.upsert", ({ messages }) => messages.forEach(({ key }) => events.push(key.remoteJid!)));
  ev.on("call", () => events.push("call"));
  for (const [name, node] of cases) {
    env.stanzas.length = 0;
    await env.receive(node);
    await new Promise((next) => setTimeout(next, 5));
    assert.equal(env.decrypted.length, 1, `${name} was decrypted`);
    assert.deepEqual(events, [], `${name} caused an event`);
    // Answered without content, so that WhatsApp does not send it again
    assert.deepEqual(env.stanzas.map(({ tag, attrs }) => [tag, attrs.id]), [["ack", node.attrs.id]], name);
  }
  assert.equal(env.incoming().length, 1);
  assert.ok(!/1111|2222|1203|words/.test(env.logged.join()), "nothing about other chats is logged");

  // Still working after all that, also under my other ID
  await env.receive(stanza({ from: "15550001111@s.whatsapp.net", recipient: "15550001111@s.whatsapp.net", sender_lid: "99887766@lid" }, await phone.encrypt(note)));
  await until(() => env.incoming().length === 2, "my second message");
});

test("everything is dropped while my own ID is unknown", async (t) => {
  const env = await start(t, { knowMe: false });
  const phone = await makeDevice(env.session);
  const enc = await phone.encrypt({ conversation: "#ai hello" });
  for (const from of ["99887766@lid", "15550001111@s.whatsapp.net", "11112222@lid", "1@g.us", "status@broadcast"]) await env.receive(stanza({ from }, enc));
  assert.deepEqual([env.decrypted.length, env.incoming().length], [0, 0]);
});

test("a change in my groups does not make the library download them", async (t) => {
  const env = await start(t);
  const dirty = (type: string): BinaryNode => ({ tag: "ib", attrs: { from: "s.whatsapp.net" }, content: [{ tag: "dirty", attrs: { type, timestamp: "1766600000" } }] });
  for (const type of ["groups", "communities"]) {
    for (const handle of env.socket().ws.listeners("CB:ib,,dirty")) await handle(dirty(type));
  }
  await new Promise((next) => setTimeout(next, 50));
  assert.deepEqual(env.stanzas, []);
});

test("the backlog ends only after the messages that were waiting", async (t) => {
  const env = await start(t);
  const phone = await makeDevice(env.session);
  const waiting: BinaryNode[] = [];
  for (const words of ["one", "two", "three"]) {
    waiting.push(stanza({ from: "99887766@lid", offline: "1" }, await phone.encrypt({ conversation: `#ai ${words}` })));
  }
  env.connect();
  const receiving = waiting.map((node) => env.receive(node));
  env.socket().ev.emit("connection.update", { receivedPendingNotifications: true });
  await Promise.all(receiving);
  await until(() => env.calls.some(([name]) => name === "backlogFinished"), "the end of the backlog");
  assert.deepEqual(env.calls.map(([name, message]) => (name === "incoming" ? (message as { text: string }).text : name)), ["online", "one", "two", "three", "backlogFinished"]);
});

test("the library sends to my own devices only, under control's ID", async (t) => {
  const env = await start(t);
  const id = `${AGENT_ID_PREFIX}A1B2C3D4E5F6`;
  const phone = initAuthCreds();
  const preKey = Curve.generateKeyPair();
  const number = (value: number, size: number) => { const bytes = Buffer.alloc(size); bytes.writeUIntBE(value, 0, size); return bytes; };
  const user = (jid: string): BinaryNode => ({
    tag: "user", attrs: { jid },
    content: [
      { tag: "registration", attrs: {}, content: number(phone.registrationId, 4) },
      { tag: "identity", attrs: {}, content: phone.signedIdentityKey.public },
      { tag: "skey", attrs: {}, content: [
        { tag: "id", attrs: {}, content: number(phone.signedPreKey.keyId, 3) },
        { tag: "value", attrs: {}, content: phone.signedPreKey.keyPair.public },
        { tag: "signature", attrs: {}, content: phone.signedPreKey.signature },
      ] },
      { tag: "key", attrs: {}, content: [{ tag: "id", attrs: {}, content: number(9, 3) }, { tag: "value", attrs: {}, content: preKey.public }] },
    ],
  });
  // Plays WhatsApp's server: my devices, their keys, and the confirmation
  env.onStanza((node) => {
    const reply = (content: BinaryNode[]) => env.socket().ws.emit(`TAG:${node.attrs.id}`, { tag: "iq", attrs: { id: node.attrs.id, type: "result" }, content });
    const children = (Array.isArray(node.content) ? node.content : []) as BinaryNode[];
    if (node.tag === "message") env.socket().ws.emit(`CB:ack,id:${node.attrs.id}`, { tag: "ack", attrs: { id: node.attrs.id, class: "message" } });
    else if (node.attrs.xmlns === "encrypt") reply([{ tag: "list", attrs: {}, content: (children[0]!.content as BinaryNode[]).map(({ attrs }) => user(attrs.jid!)) }]);
    else if (node.attrs.xmlns === "usync") {
      const list = (children[0]!.content as BinaryNode[]).find(({ tag }) => tag === "list")!;
      const devices: BinaryNode = { tag: "devices", attrs: {}, content: [{ tag: "device-list", attrs: {}, content: [0, 7].map((device) => ({ tag: "device", attrs: { id: String(device), "key-index": "1" } })) }] };
      reply([{ tag: "usync", attrs: {}, content: [{ tag: "list", attrs: {}, content: (list.content as BinaryNode[]).map(({ attrs }) => ({ tag: "user", attrs: { jid: attrs.jid! }, content: [devices] })) }] }]);
    }
  });
  env.connect();
  await until(() => env.calls.length > 0, "control to know that WhatsApp is connected");
  await env.bridge().call("send", { id, text: "Done." });
  const messages = env.stanzas.filter(({ tag }) => tag === "message");
  assert.deepEqual(messages.map(({ attrs }) => [attrs.to, attrs.id]), [["99887766@lid", id]]);
  const sentTo = JSON.stringify(messages).match(/[\w.:]+@[\w.]+/g)!;
  assert.ok(sentTo.length > 0 && sentTo.every((jid) => /^(99887766(:\d+)?@lid|15550001111(:\d+)?@s\.whatsapp\.net)$/.test(jid)), sentTo.join());
});

test("after a lost connection the bridge connects again and guards the new connection too", async (t) => {
  const env = await start(t);
  const phone = await makeDevice(env.session);
  env.connect();
  const old = env.socket();
  const error = Object.assign(new Error("lost"), { output: { statusCode: 408 } });
  old.ev.emit("connection.update", { connection: "close", lastDisconnect: { error, date: new Date() } });
  old.ws.emit("close");
  await old.end(undefined);
  await until(() => env.socket() !== old, "a new connection");
  env.connect();
  await env.receive(stanza({ from: "99887766@lid", recipient: "13135550002@bot" }, await phone.encrypt({ conversation: "#ai private" })));
  await env.receive(stanza({ from: "99887766@lid" }, await phone.encrypt({ conversation: "#ai hello" })));
  await until(() => env.incoming().length === 1, "my message");
  assert.equal(env.decrypted.length, 1);
  assert.deepEqual(env.calls.filter(([name]) => name === "online").map(([, state]) => (state as { connected: boolean }).connected), [true, false, true]);
  assert.deepEqual([1, 2, 3, 10].map(retryDelay), [2_000, 4_000, 8_000, 60_000]);
});

test("when WhatsApp ends the link, control is told and the bridge stops", async (t) => {
  const env = await start(t);
  env.connect();
  await until(() => env.calls.length === 1, "online");
  await env.logOut();
  await until(env.stopped, "the bridge to stop");
  assert.deepEqual(env.calls, [["online", { connected: true }], ["online", { connected: false }]]);
  assert.match(env.logged.join(), /pair\.ts/);
});

test("the bridge stops with exit code 3 when WhatsApp is not linked", (t) => {
  const root = testFolder(t);
  const folders = dataFolders(root);
  createKeys(folders.keys);
  mkdirSync(dirname(folders.config), { recursive: true });
  mkdirSync(folders.bridge, { recursive: true });
  writeFileSync(folders.config, JSON.stringify({ allowedRoots: [root], outputFolder: root }));
  const child = spawnSync(process.execPath, [join(import.meta.dirname, "..", "..", "packages", "bridge", "src", "index.ts")], { encoding: "utf8", env: { ...process.env, WLA_DATA: root } });
  assert.equal(child.status, 3, child.stderr);
  assert.match(child.stdout, /pair\.ts/);
});
