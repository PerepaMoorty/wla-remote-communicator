import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createKeys, listen, pipePath, stayConnected, type Incoming, type PipeServer } from "@wla/shared";
import type { DownloadableMessage } from "baileys";
import { makeDelivery } from "../../packages/bridge/src/delivery.ts";
import { openSpool } from "../../packages/bridge/src/spool.ts";
import { openStore } from "../../packages/bridge/src/store.ts";
import { testFolder } from "../helpers.ts";

const text = (id: string) => ({ message: { kind: "text" as const, id, sentAt: 1, text: `request ${id}`, marked: true, replyTo: null } });
const voice = (id: string) => ({ message: { kind: "voice" as const, id, sentAt: 1, audio: "", replyTo: null }, voice: { directPath: `/${id}`, mediaKey: Buffer.from("key") } });

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 8_000; !done(); await new Promise((next) => setTimeout(next, 10))) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
  }
}

/** A bridge without WhatsApp, talking to a real pipe server that plays control. */
function start(t: TestContext, download: (voice: DownloadableMessage) => Promise<Buffer> = async () => Buffer.from("sound")) {
  let end = async () => {};
  t.after(() => end()); // before the test folders are removed
  const folder = testFolder(t);
  const keys = testFolder(t);
  createKeys(keys);
  const pipe = pipePath(`wla-test-${randomBytes(6).toString("hex")}`);
  const calls: string[] = [];
  const received: Incoming[] = [];
  const logged: string[] = [];
  let store = openStore(folder);
  let server: PipeServer | undefined;
  let stop = new AbortController();

  function startBridge() {
    const spool = openSpool(store);
    const delivery = makeDelivery({ spool, download, log: (line) => logged.push(line), retryMs: 50 });
    stop = new AbortController();
    const ended = stayConnected({ role: "bridge", keys, pipe, signal: stop.signal, onConnect: delivery.controlConnected });
    return { spool, delivery, ended };
  }
  end = async () => {
    stop.abort();
    await server?.close();
    store.db.close();
  };
  return {
    calls, received, logged, startBridge,
    async startControl(incoming: (message: Incoming) => unknown = () => {}) {
      server = await listen({
        keys, pipe,
        handlers: () => ({
          async incoming(message: Incoming) {
            calls.push(message.id);
            received.push(message);
            await incoming(message);
          },
          backlogFinished: () => void calls.push("backlog finished"),
          online: ({ connected }) => void calls.push(connected ? "online" : "offline"),
        }),
      });
    },
    stopControl: () => server!.close(),
    /** Ends the bridge side without any goodbye and opens the same files again. */
    async restartBridge(ended: Promise<void>) {
      stop.abort();
      store.db.close();
      await ended;
      store = openStore(folder);
      return startBridge();
    },
  };
}

test("messages wait for control, arrive in order, and the backlog ends last", async (t) => {
  const env = start(t);
  const { spool, delivery } = env.startBridge();
  await delivery.setOnline(true);
  for (const id of ["A1", "A2", "A1", "A3"]) spool.add(id, id === "A2" ? voice(id) : text(id));
  await delivery.run();
  delivery.backlogFinished();
  await env.startControl();
  await until(() => env.calls.includes("backlog finished"), "the end of the backlog");
  assert.deepEqual(env.calls, ["online", "A1", "A2", "A3", "backlog finished"]);
  assert.deepEqual(env.received[1], { ...voice("A2").message, audio: Buffer.from("sound").toString("base64") });
  assert.equal(spool.next(), null);

  spool.add("A4", text("A4"));
  await delivery.run();
  assert.equal(env.calls.at(-1), "A4");

  // A new connection to WhatsApp brings a new backlog
  await delivery.setOnline(false);
  await delivery.setOnline(true);
  spool.add("A5", text("A5"));
  await delivery.run();
  delivery.backlogFinished();
  await until(() => env.calls.length === 10, "the second backlog");
  assert.deepEqual(env.calls.slice(6), ["offline", "online", "A5", "backlog finished"]);
});

test("a message is sent again when control stops before answering", async (t) => {
  const env = start(t);
  const { spool, delivery } = env.startBridge();
  await env.startControl(() => new Promise(() => {})); // takes the message but never saves it
  await delivery.setOnline(true);
  delivery.backlogFinished();
  await until(() => env.calls.includes("backlog finished"), "the connection");
  spool.add("A1", text("A1"));
  spool.add("A2", text("A2"));
  void delivery.run();
  await until(() => env.calls.includes("A1"), "the first try");
  await env.stopControl();
  assert.equal(spool.next()?.entry.message.id, "A1");
  env.calls.length = 0;
  await env.startControl();
  await until(() => env.calls.includes("backlog finished"), "the second try");
  assert.deepEqual(env.calls, ["online", "A1", "A2", "backlog finished"]);
});

test("a message is sent again when the bridge stops before control answers", async (t) => {
  const env = start(t);
  const first = env.startBridge();
  let save = false;
  await env.startControl(() => (save ? undefined : new Promise(() => {})));
  first.spool.add("A1", text("A1"));
  first.spool.add("A2", text("A2"));
  await until(() => (void first.delivery.run(), env.calls.length > 0), "the first try");
  save = true;
  const second = await env.restartBridge(first.ended);
  await until(() => env.calls.length === 3, "the second try");
  assert.deepEqual(env.calls, ["A1", "A1", "A2"]);
  await until(() => second.spool.next() === null, "an empty spool");
});

test("a message that control could not save is tried again", async (t) => {
  const env = start(t);
  const { spool, delivery } = env.startBridge();
  let failures = 2;
  await env.startControl(() => {
    if (failures-- > 0) throw new Error("the disk is full");
  });
  spool.add("A1", text("A1"));
  spool.add("A2", text("A2"));
  await until(() => (void delivery.run(), env.calls.length === 4), "four tries");
  assert.deepEqual(env.calls, ["A1", "A1", "A1", "A2"]);
  assert.match(env.logged.join(), /the disk is full/);
});

test("a voice note waits while offline and is skipped only if it can never be downloaded", async (t) => {
  let tries = 0;
  const env = start(t, async () => (tries++, Promise.reject(new Error("fetch failed"))));
  const { spool, delivery } = env.startBridge();
  await env.startControl();
  spool.add("V1", voice("V1"));
  spool.add("A2", text("A2"));
  await until(() => tries > 5, "tries while offline");
  assert.equal(env.calls.length, 0);
  await delivery.setOnline(true);
  await until(() => env.calls.includes("A2"), "the next message");
  assert.ok(!env.calls.includes("V1"));
  assert.match(env.logged.join(), /voice note was skipped/);
});
