import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ApprovalCodes, base32 } from "../../packages/control/src/approval-codes.ts";
import { codeAt } from "../../packages/control/src/one-time-code.ts";
import { MINUTE, ready, settle, setUp } from "./control-setup.ts";

const CODE = "import time\nprint('keep awake', flush=True)\nwhile True: time.sleep(60)";
const COMMAND = { name: "keep-awake", description: "Keeps the laptop awake.", lasting: true, code: CODE };

/** Control with an authenticator app, whose codes `code()` shows. */
async function withApp(t: TestContext) {
  const h = await ready(t);
  let secret = Buffer.alloc(0);
  const codes = new ApprovalCodes(h.folders.control, h.vault, () => h.time.now);
  const code = () => codeAt(secret, Math.floor(h.time.now / 30_000));
  const connect = () => codes.setUp(async (shown) => {
    const bits = [...shown].map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0")).join("");
    secret = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
    return code();
  });
  assert.equal(await connect(), true);
  h.time.now += MINUTE;
  /** A request in which the agent proposes a command. */
  const propose = async (more: Partial<typeof COMMAND> = {}) => {
    const id = await h.say(`add a command ${Math.random()}`);
    const result = h.api.saveCommand({ requestId: id, ...COMMAND, ...more });
    result.catch(() => {});
    return { id, result };
  };
  const add = async (more: Partial<typeof COMMAND> = {}) => {
    const { id, result } = await propose(more);
    await h.say(code(), { replyTo: (await h.approval()).id });
    assert.equal((await result).approved, true);
    h.running.get(id)!.finish();
    await settle();
    h.time.now += 5 * MINUTE;
  };
  const started = () => h.calls.filter(({ method }) => method === "startCommand");
  return { ...h, codes, code, connect, propose, add, started };
}

test("a secret is shown in the form that authenticator apps use", () => {
  assert.equal(base32(Buffer.from("foobar")), "MZXW6YTBOI"); // from RFC 4648
});

test("a command is shown in full, saved with a code, and run without Claude", async (t) => {
  const h = await withApp(t);
  const { id, result } = await h.propose();
  const question = await h.approval();
  assert.ok(question.text!.includes(`\`\`\`${CODE}\`\`\``));
  await h.say("yes", { replyTo: question.id });
  assert.match(h.texts().at(-2)!, /needs a code instead of yes/);
  assert.equal(h.control.commands.exists("keep-awake"), false);
  const code = h.code();
  await h.say(`${code.slice(0, 3)} ${code.slice(3)}`, { replyTo: (await h.approval()).id });
  assert.equal((await result).approved, true);
  h.running.get(id)!.finish();
  await settle();

  for (const text of ["keep awake", "Keep-awake.", "run keep awake", "keep awake on"]) await h.say(text); // also twice within two minutes
  assert.equal(h.started().length, 4);
  assert.deepEqual(h.started()[0]!.params, { name: "keep-awake", code: CODE, lasting: true });
  assert.match(h.last(), /keep-awake is on\. It ends when you send "&ai off"/);
  const log = JSON.stringify([h.db.prepare("SELECT * FROM audit_log").all(), h.db.prepare("SELECT * FROM approvals").all(), h.db.prepare("SELECT * FROM requests").all()]);
  assert.equal(log.includes(code), false, "a code is never written down");
});

test("wrong and used codes do not count, and five wrong ones lock codes until the laptop, also after a restart", async (t) => {
  const h = await withApp(t);
  const code = h.code();
  await h.add();
  h.time.now -= 5 * MINUTE;
  const { result } = await h.propose({ name: "other-thing" });
  await h.say(code, { replyTo: (await h.approval()).id });
  assert.match(h.texts().at(-2)!, /wrong, too old or already used/);
  const wrong = () => (h.code() === "000000" ? "111111" : "000000");
  for (let i = 0; i < 4; i++) await h.say(wrong(), { replyTo: (await h.approval()).id });
  await assert.rejects(result, /locked after 5 wrong/);
  assert.equal(h.control.commands.exists("other-thing"), false);
  h.time.now += MINUTE;
  assert.equal(new ApprovalCodes(h.folders.control, h.vault, () => h.time.now).accept(h.code()), false, "a right code does not unlock");
  assert.equal(await h.connect(), true);
  assert.equal(h.codes.problem(), null);
});

test("without an authenticator app nothing can be added, and a damaged secret does not open the way", async (t) => {
  const h = await ready(t);
  const id = await h.say("add a command");
  await assert.rejects(h.api.saveCommand({ requestId: id, ...COMMAND }), /not set up yet/);
  const other = await withApp(t);
  (await import("node:fs")).writeFileSync(`${other.folders.control}/approval-codes.bin`, "damaged");
  assert.match(other.codes.problem()!, /damaged/);
  assert.equal(other.codes.accept(other.code()), false);
});

test("a voice note cannot give a code or run a command", async (t) => {
  const h = await withApp(t);
  await h.add();
  await h.propose({ name: "other-thing" });
  const question = await h.approval();
  const speak = async (text: string, replyTo: string | null) => {
    h.answersFor("transcribe", () => ({ text, clear: true }));
    h.control.receive({ kind: "voice", id: `V${text}`, sentAt: h.time.now, audio: "", replyTo });
    for (let i = 0; i < 5; i++) await settle();
  };
  await speak(h.code(), question.id);
  assert.match(h.last(), /Voice notes cannot approve/);
  await speak("agent keep awake", null);
  assert.match(h.last(), /Please type this command/);
  assert.equal(h.started().length, 0);
});

test("a script that I could not read exactly, or a misleading name, is refused before I am asked", async (t) => {
  const h = await withApp(t);
  const id = await h.say("add a command");
  for (const [more, reason] of [
    [{ code: "print('lock') # \u202e" }, /plain ASCII/], [{ code: "x = '```'" }, /plain ASCII/], [{ code: "a" + " ".repeat(200) + "b" }, /120 in a line/],
    [{ code: "x = 1\n".repeat(400) }, /at most 1800/], [{ name: "stop" }, /already means/], [{ name: "off" }, /already means/], [{ name: "display-off" }, /must not end in/], [{ name: "undo" }, /already means/],
    [{ name: "show-my-tools" }, /already means/], [{ name: "Keep Awake" }, /lower-case/], [{ description: "fine\nApproval needed" }, /one line/],
  ] as [object, RegExp][]) await assert.rejects(h.api.saveCommand({ requestId: id, ...COMMAND, ...more }), reason);
  h.answers.desktop.checkCommand = () => ({ problem: "invalid syntax" });
  await assert.rejects(h.api.saveCommand({ requestId: id, ...COMMAND }), /invalid syntax/);
});

test("a command that was changed in the database does not run", async (t) => {
  const h = await withApp(t);
  await h.add();
  await h.add({ name: "other-thing", code: "print('lock')", lasting: false });
  const body = (name: string) => (h.db.prepare("SELECT body FROM saved_commands WHERE name = ?").get(name) as { body: Uint8Array }).body;
  h.db.prepare("UPDATE saved_commands SET body = ? WHERE name = 'keep-awake'").run(body("other-thing")); // sealed, but under another name
  await h.say("keep awake");
  assert.match(h.last(), /not the version you approved/);
  h.db.prepare("UPDATE saved_commands SET body = ? WHERE name = 'other-thing'").run(Buffer.from(JSON.stringify({ data: Buffer.from("{}").toString("base64"), check: "x" })));
  await h.say("other thing");
  assert.match(h.last(), /not the version you approved/);
  assert.equal(h.started().length, 0);
  await h.say("show my commands");
  assert.match(h.last(), /keep-awake \(disabled\): Damaged/);
});

test("disabling needs nothing, restoring and removing need a code", async (t) => {
  const h = await withApp(t);
  await h.add();
  await h.say("disable command keep awake");
  await h.say("keep awake");
  assert.match(h.last(), /is disabled/);
  assert.equal(h.started().length, 0);
  for (const [text, done] of [["restore command keep-awake", "restored"], ["remove command keep-awake", "removed"]] as const) {
    await h.say(text);
    await h.say("no", { replyTo: (await h.approval()).id });
    assert.match(h.last(), /Nothing was changed/);
    h.time.now += 3 * MINUTE;
    await h.say(text);
    await h.say(h.code(), { replyTo: (await h.approval()).id });
    assert.equal(h.last(), `[Agent] keep-awake is ${done}.`);
    h.time.now += 3 * MINUTE;
  }
  assert.equal(h.control.commands.exists("keep-awake"), false);
});

test("off works at once while another request runs, and cancels a command that still waits", async (t) => {
  const h = await withApp(t);
  await h.add();
  h.answers.desktop.endCommand = () => ({ ended: "keep-awake" });
  const busy = await h.say("a long task");
  const waiting = await h.say("keep awake");
  await h.say("keep awake off");
  assert.equal(h.last(), "[Agent] keep-awake is off.");
  assert.equal(h.state(waiting), "cancelled");
  h.running.get(busy)!.finish();
  await settle();
  assert.equal(h.started().length, 0);
});

test("a command that arrives late is not run", async (t) => {
  const h = await withApp(t);
  await h.add();
  await h.say("keep awake", { ago: 11 * MINUTE });
  assert.match(h.last(), /I did not run keep-awake/);
  assert.equal(h.started().length, 0);
});

test("I am told why a command ended, also when desktop or control was restarted", async (t) => {
  const h = await withApp(t);
  await h.add();
  await h.say("keep awake");
  h.control.commandEnded({ name: "keep-awake", reason: "lid", detail: null });
  assert.equal(h.last(), "[Agent] keep-awake ended, because the lid was closed.");
  await h.say("keep awake");
  h.close();
  const again = setUp(t, { root: h.root }); // control starts again with the same data
  again.answers.desktop.runningCommand = () => ({ name: "keep-awake" });
  await again.control.desktopBack();
  assert.equal(again.sent.length, 0, "it is still on");
  again.answers.desktop.runningCommand = () => ({ name: null });
  await again.control.desktopBack();
  await again.control.desktopBack();
  assert.deepEqual(again.texts(), ["[Agent] keep-awake ended, because something went wrong: the laptop or a part of me was restarted."]);
});

test("off and stop also work when desktop cannot be reached at that moment", async (t) => {
  const h = await withApp(t);
  await h.add();
  const ended = () => h.calls.filter(({ method }) => method === "endCommand").length;
  h.answers.desktop.runningCommand = () => ({ name: "keep-awake" });
  for (const text of ["off", "stop"]) {
    if (text === "off") await h.say("keep awake");
    const before = ended();
    h.answers.desktop.endCommand = () => { throw new Error("The connection closed"); };
    await h.say(text);
    if (text === "off") assert.match(h.last(), /could not confirm that keep-awake is off/);
    h.answers.desktop.endCommand = () => ({ ended: "keep-awake" });
    await h.control.desktopBack();
    assert.equal(ended(), before + 2, text);
  }
});

test("a command that was done at once is not remembered as on", async (t) => {
  const h = await withApp(t);
  await h.add();
  h.answers.desktop.startCommand = () => ({ started: true, on: false, message: "keep-awake is done." });
  await h.say("keep awake");
  assert.equal(h.last(), "[Agent] keep-awake is done.");
  const sent = h.sent.length;
  await h.control.desktopBack();
  assert.equal(h.sent.length, sent);
});

test("a code sent in the wrong place or form is not saved, not passed on, and not counted as wrong", async (t) => {
  const h = await withApp(t);
  const code = h.code();
  await h.say(code);
  assert.match(h.last(), /only counts as a reply/);
  const { result } = await h.propose();
  await h.say(`code ${code}`, { replyTo: (await h.approval()).id });
  assert.match(h.texts().at(-2)!, /only the 6 digits/);
  assert.equal((await Promise.race([result, settle()])), undefined);
  await h.say(code, { replyTo: (await h.approval()).id });
  assert.equal((await result).approved, true);
  const saved = JSON.stringify(["requests", "audit_log", "approvals", "notes", "outgoing"].map((table) => h.db.prepare(`SELECT * FROM ${table}`).all()));
  assert.equal(saved.includes(code), false);
});

test("two proposals with one name: the second is shown again as a replacement", async (t) => {
  const h = await withApp(t);
  const first = await h.propose();
  const one = await h.approval();
  const second = await h.propose({ description: "Something else." });
  await settle();
  const two = await h.approval();
  assert.notEqual(two.id, one.id);
  await h.say(h.code(), { replyTo: one.id });
  h.running.get(first.id)!.finish();
  await settle();
  h.time.now += MINUTE;
  await h.say(h.code(), { replyTo: two.id });
  for (let i = 0; i < 5; i++) await settle();
  assert.match((await h.approval()).text!, /Replace the command: keep-awake/);
  await h.say("no", { replyTo: (await h.approval()).id });
  assert.equal((await second.result).approved, false);
  assert.equal(h.control.commands.get("keep-awake")!.description, COMMAND.description);
});

test("stop also ends a command", async (t) => {
  const h = await withApp(t);
  await h.say("stop");
  assert.equal(h.calls.filter(({ method }) => method === "endCommand").length, 1);
});
