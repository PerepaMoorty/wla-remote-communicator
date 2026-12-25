import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_ID_PREFIX } from "@wla/shared";
import { HOUR, MINUTE, ready, setUp, settle } from "./control-setup.ts";

test("a request runs, is answered once and is logged", async (t) => {
  const h = await ready(t);
  const id = await h.say("find the contract");
  assert.equal(h.state(id), "running");
  h.running.get(id)!.finish();
  await settle();
  assert.equal(h.state(id), "done");
  assert.deepEqual(h.texts(), ["[Agent] Done: find the contract"]);
  assert.ok(h.sent[0]!.id.startsWith(AGENT_ID_PREFIX));
  assert.equal(h.control.log.verify(), null);
});

test("the same WhatsApp message delivered twice runs once", async (t) => {
  const h = await ready(t);
  const id = await h.say("find the contract", { id: "SAME" });
  h.running.get(id)!.finish();
  await settle();
  await h.say("find the contract", { id: "SAME" });
  assert.equal(h.calls.filter((call) => call.method === "run").length, 1);
});

test("the same text twice within two minutes runs once, later it runs again (design section 7)", async (t) => {
  const h = await ready(t);
  const first = await h.say("find the contract");
  const second = await h.say("Find the contract");
  assert.equal(h.state(second), "cancelled");
  h.running.get(first)!.finish();
  await settle();
  h.time.now += 3 * MINUTE;
  const third = await h.say("find the contract");
  assert.equal(h.state(third), "running");
});

test("requests wait for the whole backlog, run oldest first, and quote delayed requests", async (t) => {
  const h = setUp(t);
  const newer = await h.say("second", { ago: 1 * HOUR });
  const older = await h.say("first", { ago: 5 * HOUR });
  assert.equal(h.running.size, 0, "nothing runs before the backlog is complete");
  h.control.backlogFinished();
  await settle();
  assert.deepEqual([h.state(older), h.state(newer)], ["running", "queued"]);
  h.running.get(older)!.finish();
  await settle();
  assert.equal(h.state(newer), "running");
  assert.deepEqual(h.sent[0]!.quote, { id: older, text: "first" });
});

test("requests older than 72 hours are listed in one message and never run (AT-06)", async (t) => {
  const h = setUp(t);
  const old = await h.say("open the report", { ago: 73 * HOUR });
  await h.say("send the slides", { ago: 80 * HOUR });
  const fresh = await h.say("fresh one", { ago: 71 * HOUR });
  h.control.backlogFinished();
  await settle();
  assert.equal(h.state(old), "expired");
  assert.equal(h.state(fresh), "running");
  assert.equal(h.sent.length, 1);
  assert.match(h.last(), /open the report[\s\S]*send the slides/);
});

test("a stop command inside the backlog cancels everything before it runs", async (t) => {
  const h = setUp(t);
  const waiting = await h.say("open Chrome", { ago: 2 * HOUR });
  await h.say("stop", { ago: 1 * HOUR });
  h.control.backlogFinished();
  await settle();
  assert.equal(h.state(waiting), "cancelled");
  assert.equal(h.running.size, 0);
});

test("stop ends the running task, the queue and later requests, and survives a restart (AT-15)", async (t) => {
  const h = await ready(t);
  const running = await h.say("long task");
  const queued = await h.say("another");
  await h.say("stop");
  assert.deepEqual([h.state(running), h.state(queued)], ["cancelled", "cancelled"]);
  assert.match(h.last(), /^\[Agent\] Stopped\. 2 requests cancelled/);
  assert.ok(h.calls.some((call) => call.method === "abort"));
  assert.equal(h.calls.filter((call) => call.to === "runner" && call.method === "kill" && !call.params.jobId).length, 2);
  await assert.rejects(h.api.intent({ requestId: running, tool: "x", target: "" }), /no longer running/);

  h.close();
  const again = setUp(t, { root: h.root });
  again.control.recover();
  again.control.backlogFinished();
  const late = await again.say("open Chrome", { id: "LATE" });
  assert.equal(again.state(late), "cancelled");
  assert.match(again.last(), /I am stopped/);
  await again.say("open Word", { id: "LATE2" });
  assert.equal(again.sent.length, 1, "says it only once");
});

test("a task waiting for an answer lets others run and continues afterwards", async (t) => {
  const h = await ready(t);
  const first = await h.say("send the report");
  const answer = h.control.ask(first, "I found two files. Which one?", ["report-1.pdf", "report-2.pdf"]);
  await settle();
  const question = h.sent.at(-1)!;
  assert.match(question.text!, /1\. report-1\.pdf\n2\. report-2\.pdf/);
  assert.equal(h.state(first), "waiting");
  const second = await h.say("status please and more");
  assert.equal(h.state(second), "running");
  await h.say("2", { replyTo: question.id });
  assert.equal(h.state(first), "waiting", "waits until the running task is finished");
  h.running.get(second)!.finish();
  assert.equal(await answer, "2. report-2.pdf");
  assert.equal(h.state(first), "running");
});

test("a question without a reply is cancelled after 24 hours, with a notice", async (t) => {
  const h = await ready(t);
  const id = await h.say("send the report");
  const answer = assert.rejects(h.control.ask(id, "Which one?"));
  await settle();
  await h.pass(23.9 * HOUR, HOUR);
  assert.equal(h.state(id), "waiting");
  await h.pass(0.2 * HOUR);
  await answer;
  assert.equal(h.state(id), "cancelled");
  assert.match(h.last(), /no reply in 24 hours/);
});

test("long tasks report progress and pause after 15 minutes until I say yes (AT-33)", async (t) => {
  const h = await ready(t);
  const id = await h.say("long work");
  await h.api.intent({ requestId: id, tool: "run_code", target: "x" });
  await h.pass(1 * MINUTE);
  assert.match(h.last(), /Started/);
  await h.pass(4 * MINUTE);
  assert.match(h.last(), /Still working \(5 minutes\)\. Last step: run code/);
  await h.pass(10 * MINUTE);
  const question = h.sent.at(-1)!;
  assert.match(question.text!, /running for 15 minutes and is paused/);
  let next = false;
  const step = h.api.intent({ requestId: id, tool: "read_file", target: "y" }).then(() => { next = true; });
  await h.pass(30 * MINUTE);
  assert.equal(next, false, "no new step starts while paused");
  await h.say("yes", { replyTo: question.id });
  await step;
  assert.equal(next, true);
  await h.pass(14 * MINUTE);
  assert.doesNotMatch(h.last(), /is paused/);
  await h.pass(1 * MINUTE);
  assert.match(h.last(), /is paused/);
  await h.say("no", { replyTo: h.sent.at(-1)!.id });
  assert.equal(h.state(id), "cancelled");
  assert.match(h.last(), /Stopped\.\nChanged: nothing/);
});

test("after a crash, a request that changed nothing runs again, one that did is reported as uncertain (AT-18)", async (t) => {
  const h = await ready(t);
  const reading = await h.say("read something");
  h.close();
  const second = setUp(t, { root: h.root });
  second.control.recover();
  second.control.backlogFinished();
  await settle();
  assert.equal(second.state(reading), "running");
  second.control.markChanging(reading);
  second.control.recordChange(reading, "opened Chrome");
  second.close();
  const third = setUp(t, { root: h.root });
  third.control.recover();
  third.control.backlogFinished();
  await settle();
  assert.equal(third.state(reading), "failed");
  assert.match(third.last(), /cannot tell whether its last step finished[\s\S]*Changed: opened Chrome/);
  assert.equal(third.running.size, 0);
});

test("a request that keeps crashing the agent is given up after two attempts", async (t) => {
  const h = await ready(t);
  const id = await h.say("poison");
  h.control.agentGone();
  h.control.pump();
  await settle();
  assert.equal(h.state(id), "running");
  h.control.agentGone();
  assert.equal(h.state(id), "failed");
  assert.match(h.last(), /interrupted 2 times/);
});

test("replies are kept while WhatsApp is offline and sent afterwards in order, with the same IDs", async (t) => {
  const h = await ready(t);
  const id = await h.say("find it");
  h.online.bridge = false;
  h.control.bridgeOnline(false);
  h.control.messages.add(id, "one");
  h.running.get(id)!.finish({ text: "two" });
  await settle();
  assert.equal(h.sent.length, 0);
  h.online.bridge = true;
  h.control.bridgeOnline(true);
  await settle();
  assert.deepEqual(h.texts(), ["[Agent] one", "[Agent] two"]);
});

test("a follow-up carries the earlier task's record and its private-data flag", async (t) => {
  const h = await ready(t);
  const first = await h.say("read my notes");
  h.api.privateRead({ requestId: first });
  h.running.get(first)!.finish({ text: "It says X", summary: "Read notes.txt, says X" });
  await settle();
  const second = await h.say("make it shorter", { replyTo: h.sent.at(-1)!.id });
  const { request } = h.running.get(second)!;
  assert.match(request.context!, /read my notes[\s\S]*says X/);
  assert.equal(request.privateRead, true);
});

test("an unmarked message that replies to nothing of ours is ignored (AT-19)", async (t) => {
  const h = await ready(t);
  const id = await h.say("hello", { marked: false });
  const other = await h.say("hello", { replyTo: "SOMETHING-ELSE" });
  assert.deepEqual([h.state(id), h.state(other)], [undefined, undefined]);
});

test("exact commands work without the agent process", async (t) => {
  const h = await ready(t);
  h.online.agent = false;
  await h.say("Status");
  assert.match(h.last(), /CPU 14%\nMemory 9\.1 of 16\.0 GB used\nDisk C: 182 of 512 GB free\nBattery 76%, charging\nOpen: Chrome, Word/);
  await h.say("undo");
  assert.match(h.last(), /Restored plan\.docx/);
  await h.say("what did you do today?");
  assert.match(h.last(), /2 requests|3 requests/);
  const other = await h.say("something for Claude");
  assert.equal(h.state(other), "queued");
});

test("voice notes: keyword, no keyword, unclear, and never as approval", async (t) => {
  const h = await ready(t);
  const heard: { text: string; clear: boolean }[] = [];
  // The stand-in agent answers transcribe with the next prepared text
  const say = async (text: string, clear = true, replyTo: string | null = null) => {
    heard.push({ text, clear });
    const id = `V${heard.length}`;
    h.control.receive({ kind: "voice", id, sentAt: h.time.now, audio: Buffer.from("audio").toString("base64"), replyTo });
    await settle();
    return id;
  };
  h.answersFor("transcribe", () => heard.at(-1));
  const yes = await say("Agent, find the contract.");
  assert.equal(h.state(yes), "running");
  h.running.get(yes)!.finish();
  await settle();
  assert.match(h.last(), /Heard: "find the contract\."/);
  const personal = await say("Remember to buy milk");
  assert.equal(h.state(personal), undefined);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM voice_notes").get()!.n, 0, "the recording is deleted");
  assert.ok(!JSON.stringify(h.db.prepare("SELECT * FROM audit_log").all()).includes("milk"));
  await say("Agent mumble mumble", false);
  assert.match(h.last(), /I heard: "Agent mumble mumble", but I am not sure/);

  const id = await h.say("open Word");
  const approval = h.control.approve(id, async () => ({ action: { a: 1 }, text: "Do it" }));
  await settle();
  const question = h.sent.at(-1)!;
  await say("Yes.", true, question.id);
  assert.match(h.last(), /Voice notes cannot approve/);
  assert.equal(h.state(id), "waiting");
  await h.say("yes", { replyTo: question.id });
  assert.deepEqual(await approval, { approved: true, comment: null });
});

test("edited, deleted and attached messages", async (t) => {
  const h = await ready(t);
  const running = await h.say("first");
  const queued = await h.say("second");
  h.control.receive({ kind: "edited", id: queued });
  await settle();
  assert.match(h.last(), /original text: "second"/);
  h.control.receive({ kind: "deleted", id: queued });
  assert.equal(h.state(queued), "cancelled");
  h.control.receive({ kind: "deleted", id: running });
  assert.equal(h.state(running), "running");
  h.control.receive({ kind: "attachment", id: "A1", sentAt: h.time.now, replyTo: null });
  await settle();
  assert.match(h.last(), /not supported yet/);
});

test("secrets never reach WhatsApp or the log", async (t) => {
  const h = await ready(t);
  const secret = "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);
  const id = await h.say(`check ${secret}`);
  h.running.get(id)!.finish({ text: `The token is ${secret}` });
  await settle();
  assert.ok(!h.last().includes(secret));
  assert.ok(!JSON.stringify(h.db.prepare("SELECT * FROM audit_log").all()).includes(secret));
});

test("a message WhatsApp refuses does not block the ones after it; a lost connection keeps the order", async (t) => {
  const h = await ready(t);
  let problem: string | null = "WhatsApp refused the message (code 479)";
  h.refuse = () => problem;
  h.control.messages.add(null, "bad");
  await settle();
  problem = "The connection was lost before WhatsApp confirmed the message";
  h.control.messages.add(null, "one");
  h.control.messages.add(null, "two");
  await settle();
  assert.equal(h.sent.length, 0);
  problem = null;
  h.control.tick();
  await settle();
  assert.deepEqual(h.texts(), ["[Agent] one", "[Agent] two"]);
});
