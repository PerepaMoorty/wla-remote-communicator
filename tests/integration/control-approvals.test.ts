import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hashFile } from "@wla/shared";
import { HOUR, MINUTE, ready, settle, setUp } from "./control-setup.ts";

/** A request that wants to replace a file, stopped at the approval message. */
async function replacing(t: Parameters<typeof ready>[0]) {
  const h = await ready(t);
  const id = await h.say("edit the plan");
  const original = join(h.documents, "plan.txt");
  writeFileSync(original, "old");
  const replica = h.jobFile(id, "out/plan.txt", "new");
  const outboxFile = join(h.folders.outbox, "copy", "plan.txt");
  mkdirSync(join(outboxFile, ".."));
  writeFileSync(outboxFile, "new");
  h.api.sendFile({ requestId: id, outboxFile, sha256: await hashFile(replica), name: "plan.txt" });
  const result = h.api.replaceFile({ requestId: id, original, originalSha256: await hashFile(original), replica, summary: "new text" });
  result.catch(() => {});
  const question = await h.approval();
  const replaced = () => h.calls.filter((call) => call.method === "replace");
  return { h, id, replica, result, question, replaced };
}

test("a replacement needs a yes in reply to its own message, and passes on exactly what was approved", async (t) => {
  const { h, replica, result, question, replaced } = await replacing(t);
  assert.match(question.text!, /Approval needed\nReplace: Documents.plan\.txt/);
  await h.say("yes"); // marked, but not a reply to the approval
  assert.equal(replaced().length, 0);
  await h.say("yes", { replyTo: h.sent[0]!.id }); // a reply to another message
  assert.equal(replaced().length, 0);
  await h.say("Yes", { replyTo: question.id });
  h.running.forEach(({ request, finish }) => request.text === "yes" && finish()); // the stray "yes" ran as a request of its own
  assert.equal((await result).approved, true);
  assert.equal(replaced()[0]!.params.replicaSha256, await hashFile(replica));
});

test("a sent copy is deleted from the outbox", async (t) => {
  const { h } = await replacing(t);
  assert.equal(h.sent[0]!.file!.name, "plan.txt");
  assert.deepEqual(readdirSync(h.folders.outbox), []);
});

test("no, or any other text, does not approve; the text comes back as a correction (AT-27)", async (t) => {
  for (const [reply, comment] of [["no", null], ["yes but change the title", "yes but change the title"], ["ok", "ok"]] as const) {
    const { h, result, question, replaced } = await replacing(t);
    await h.say(reply, { replyTo: question.id });
    const answer = await result;
    assert.deepEqual([answer.approved, answer.comment, replaced().length], [false, comment, 0]);
  }
});

test("an approval works once: a second yes, or an old message ID, does nothing (ST-08)", async (t) => {
  const { h, result, question, replaced } = await replacing(t);
  await h.say("yes", { replyTo: question.id });
  await result;
  await h.say("yes", { replyTo: question.id });
  assert.match(h.last(), /no longer open \(yes\), so nothing was done/);
  assert.equal(replaced().length, 1);
});

test("an approval expires after 24 hours", async (t) => {
  const { h, id, result, question, replaced } = await replacing(t);
  await h.pass(24 * HOUR, HOUR);
  await assert.rejects(result);
  assert.equal(h.state(id), "cancelled");
  await h.say("yes", { replyTo: question.id });
  assert.match(h.last(), /no longer open \(expired\)/);
  assert.equal(replaced().length, 0);
});

test("a yes that arrives after the deadline does not count, even before the clean-up has run", async (t) => {
  const { h, result, question, replaced } = await replacing(t);
  h.time.now += 25 * HOUR;
  await h.say("yes", { replyTo: question.id });
  assert.equal((await result).approved, false);
  assert.equal(replaced().length, 0);
});

test("if the action changes after I was asked, my yes does not count (ST-09)", async (t) => {
  const { h, replica, result, question, replaced } = await replacing(t);
  writeFileSync(replica, "something else");
  await h.say("yes", { replyTo: question.id });
  await assert.rejects(result, /must be sent to me before/);
  assert.equal(replaced().length, 0);
});

test("an edited copy that was never sent to me cannot be approved", async (t) => {
  const h = await ready(t);
  const id = await h.say("edit the plan");
  const replica = h.jobFile(id, "out/plan.txt", "new");
  await assert.rejects(h.api.replaceFile({ requestId: id, original: join(h.documents, "plan.txt"), originalSha256: "", replica, summary: "" }), /must be sent to me/);
});

test("an approval does not survive a restart", async (t) => {
  const { h, id, question } = await replacing(t);
  h.close();
  const again = setUp(t, { root: h.root });
  again.control.recover();
  again.control.backlogFinished();
  await settle();
  assert.equal(again.state(id), "cancelled");
  await again.say("yes", { replyTo: question.id, id: "AFTER" });
  assert.match(again.last(), /no longer open/);
  assert.equal(again.calls.filter((call) => call.method === "replace").length, 0);
});

test("stop during an approval cancels it", async (t) => {
  const { h, result, question, replaced } = await replacing(t);
  await h.say("stop", { replyTo: question.id });
  await assert.rejects(result);
  await h.say("yes", { replyTo: question.id });
  assert.equal(replaced().length, 0);
});

test("paths outside the request's own job folder are refused", async (t) => {
  const h = await ready(t);
  const id = await h.say("save it");
  const other = h.jobFile("OTHER", "out/a.txt", "x");
  for (const source of [other, join(h.folders.jobs, id, "..", "OTHER", "out", "a.txt"), h.folders.control]) {
    await assert.rejects(async () => h.api.saveOutput({ requestId: id, source, name: "a.txt" }), /not in the job folder/);
  }
  await assert.rejects(async () => h.api.sendFile({ requestId: id, outboxFile: other, sha256: "", name: "a.txt" }), /not in the outbox/);
});

test("results go to Agent Output without approval and never overwrite", async (t) => {
  const h = await ready(t);
  const id = await h.say("make it");
  const source = h.jobFile(id, "out/a.pdf", "x");
  const taken = new Set([join(h.config.outputFolder, "a.pdf")]);
  h.answers.desktop.saveNew = ({ target }) => (taken.has(target) ? { done: false, message: "a.pdf already exists", path: null } : { done: true, message: "Saved", path: target });
  assert.equal((await h.api.saveOutput({ requestId: id, source, name: "a.pdf" })).path, join(h.config.outputFolder, "a (2).pdf"));
});

test("the web is free until private data was read, then each use needs approval (SR-15)", async (t) => {
  const h = await ready(t);
  const id = await h.say("search something");
  assert.equal((await h.api.webAllowed({ requestId: id, what: "search cats" })).approved, true);
  h.api.findSentEmails({ requestId: id, account: "work", query: "x" });
  const asked = h.api.webAllowed({ requestId: id, what: "search my secret plan" });
  await h.approval();
  assert.match(h.last(), /Use the web: search my secret plan/);
  await h.say("no", { replyTo: h.sent.at(-1)!.id });
  assert.equal((await asked).approved, false);
});

test("code with internet access is shown with its addresses and files, and needs approval (FR-24, SR-13)", async (t) => {
  const h = await ready(t);
  const id = await h.say("get rates");
  h.jobFile(id, "job/main.py", 'get("https://rates.example.com/today")');
  h.jobFile(id, "job/in/a.txt", "x");
  h.jobFile(id, "job/input.json", JSON.stringify({ inputs: {}, files: { a: ["in/a.txt"] } }));
  const folder = join(h.folders.jobs, id, "job");
  assert.equal((await h.api.runCode({ requestId: id, folder })).approved, true, "no internet, no question");
  const run = h.api.runCode({ requestId: id, folder, internet: true, reason: "exchange rates" });
  await h.approval();
  assert.match(h.last(), /https:\/\/rates\.example\.com\/today[\s\S]*Files it can read: a\.txt/);
  await h.say("yes", { replyTo: h.sent.at(-1)!.id });
  assert.equal((await run).approved, true);
  assert.deepEqual(h.calls.filter((call) => call.method === "run" && call.to === "runner").map((call) => call.params.internet), [false, true]);
});

test("a package needs approval with its exact name and version (ST-11)", async (t) => {
  const h = await ready(t);
  const id = await h.say("do it");
  const folder = join(h.jobFile(id, "job/main.py", ""), "..");
  await assert.rejects(h.api.addPackage({ requestId: id, folder, name: "x; rm", version: "1.0", reason: "" }), /plain name/);
  const adding = h.api.addPackage({ requestId: id, folder, name: "qrcode", version: "8.2", reason: "QR codes" });
  await h.approval();
  assert.match(h.last(), /qrcode, version 8\.2/);
  await h.say("no", { replyTo: h.sent.at(-1)!.id });
  assert.equal((await adding).approved, false);
  assert.ok(!h.calls.some((call) => call.method === "addPackage"));
});

function writeTool(h: Awaited<ReturnType<typeof ready>>, id: string, code: string, name = "word-to-pdf") {
  h.jobFile(id, "tool/main.py", code);
  h.jobFile(id, "tool/tool.json", JSON.stringify({ name, description: "Converts a Word file to PDF", examples: ["convert the agenda to PDF"], inputs: { file: { type: "file" } }, output: { type: "file" }, internet: false, builtFor: "x" }));
  return join(h.folders.jobs, id, "tool");
}

test("tools: approve, find, run, new version, old version kept (FR-23 to FR-27)", async (t) => {
  const h = await ready(t);
  const id = await h.say("convert");
  let saving = h.api.saveTool({ requestId: id, folder: writeTool(h, id, "v1") });
  await h.approval();
  assert.match(h.last(), /Save this as a tool[\s\S]*Uses the internet: no/);
  await h.say("yes", { replyTo: h.sent.at(-1)!.id });
  assert.deepEqual(await saving, { approved: true, comment: null, name: "word-to-pdf", version: 1 });
  assert.equal((await h.api.findTools({ query: "make my word document a pdf" }))[0].name, "word-to-pdf");
  assert.deepEqual(await h.api.findTools({ query: "zebra" }), []);

  await assert.rejects(h.api.saveTool({ requestId: id, folder: writeTool(h, id, "v2") }), /already exists/);
  saving = h.api.saveTool({ requestId: id, folder: writeTool(h, id, "v2"), replaces: "word-to-pdf" });
  await h.approval();
  await h.say("yes", { replyTo: h.sent.at(-1)!.id });
  assert.equal((await saving).version, 2);
  assert.equal(h.control.tools.current("word-to-pdf")!.version, 2);
  assert.match(h.control.tools.previousVersion("word-to-pdf"), /back to version 1/);
  assert.equal(h.control.tools.current("word-to-pdf")!.version, 1);

  const folder = join(h.jobFile(id, "run/input.json", "{}"), "..");
  assert.equal((await h.api.runTool({ requestId: id, name: "word-to-pdf", folder })).ok, true);
  h.control.tools.setEnabled("word-to-pdf", false);
  await assert.rejects(h.api.runTool({ requestId: id, name: "word-to-pdf", folder }), /disabled/);
  assert.deepEqual(await h.api.findTools({ query: "word pdf" }), []);
});

test("changing the candidate after the question does not change what is saved", async (t) => {
  const h = await ready(t);
  const id = await h.say("convert");
  const folder = writeTool(h, id, "good");
  const saving = h.api.saveTool({ requestId: id, folder });
  await h.approval();
  writeFileSync(join(folder, "main.py"), "bad");
  await h.say("yes", { replyTo: h.sent.at(-1)!.id });
  await saving;
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(join(h.control.tools.folder("word-to-pdf", 1), "main.py"), "utf8"), "good");
});

test("a tool whose files changed after approval is refused and logged (ST-07)", async (t) => {
  const h = await ready(t);
  const id = await h.say("convert");
  const saving = h.api.saveTool({ requestId: id, folder: writeTool(h, id, "good") });
  await h.approval();
  await h.say("yes", { replyTo: h.sent.at(-1)!.id });
  await saving;
  writeFileSync(join(h.control.tools.folder("word-to-pdf", 1), "main.py"), "bad");
  const folder = join(h.jobFile(id, "run/input.json", "{}"), "..");
  await assert.rejects(h.api.runTool({ requestId: id, name: "word-to-pdf", folder }), /not the ones you approved/);
  assert.ok(!h.calls.some((call) => call.to === "runner" && call.method === "run"));
  assert.match(h.control.log.report(new Date(0), new Date(h.time.now + HOUR)), /Blocked: word-to-pdf \(its files are not the ones you approved\)/);
});

test("a failed run marks the tool broken but usable, and a good run clears it", async (t) => {
  const h = await ready(t);
  const id = await h.say("convert");
  mkdirSync(join(h.root, "starter"), { recursive: true });
  const source = writeTool(h, id, "v1");
  const { cpSync } = await import("node:fs");
  cpSync(source, join(h.root, "starter", "word-to-pdf"), { recursive: true });
  await h.control.tools.addStarterTools(join(h.root, "starter"));
  await h.control.tools.addStarterTools(join(h.root, "starter"));
  const folder = join(h.jobFile(id, "run/input.json", "{}"), "..");
  h.answers.runner.run = () => ({ ok: false, text: "", outputs: [], problem: "KeyError" });
  await h.api.runTool({ requestId: id, name: "word-to-pdf", folder });
  assert.equal(h.control.tools.current("word-to-pdf")!.status, "broken");
  h.answers.runner.run = () => ({ ok: true, text: "", outputs: [], problem: null });
  await h.api.runTool({ requestId: id, name: "word-to-pdf", folder });
  const tool = h.control.tools.current("word-to-pdf")!;
  assert.deepEqual([tool.version, tool.status, tool.runs, tool.failures], [1, "active", 2, 1]);
});

test("a changed, deleted or missing log row is noticed (ST-14)", async (t) => {
  for (const damage of [
    "UPDATE audit_log SET detail = '{}' WHERE seq = 2",
    "DELETE FROM audit_log WHERE seq = 2",
    "DELETE FROM audit_log WHERE seq = (SELECT max(seq) FROM audit_log)",
  ]) {
    const h = await ready(t);
    const id = await h.say("one");
    h.running.get(id)!.finish();
    await settle();
    h.control.log.write({ event: "error", detail: "x" });
    assert.equal(h.control.log.verify(), null);
    assert.throws(() => h.db.exec(damage), /cannot be changed/, "normal statements are refused");
    h.db.exec("DROP TRIGGER audit_log_no_update; DROP TRIGGER audit_log_no_delete");
    h.db.exec(damage);
    assert.match(h.control.log.verify()!, /was changed|is missing/);
    h.control.log.write({ event: "error", detail: "later" });
    assert.match(h.control.log.verify()!, /was changed|is missing/, "still visible after new rows");
    assert.match(h.control.log.report(new Date(0), new Date(h.time.now + HOUR)), /^Warning/);
  }
});

test("the intent is on disk before the action and names the request", async (t) => {
  const h = await ready(t);
  const id = await h.say("open Chrome");
  await h.api.intent({ requestId: id, tool: "open_item", target: "Chrome" });
  const row = h.db.prepare("SELECT request_id, tool, target FROM audit_log WHERE event = 'intent'").get();
  assert.deepEqual({ ...row }, { request_id: id, tool: "open_item", target: "Chrome" });
  await assert.rejects(h.api.intent({ requestId: "UNKNOWN", tool: "x", target: "" }), /no longer running/);
});

test("a failure names what was changed; a lost connection says unknown", async (t) => {
  const h = await ready(t);
  const id = await h.say("open Chrome and fail");
  await h.api.openItem({ requestId: id, app: "Chrome" });
  h.answers.desktop.close = () => { throw new Error("The connection closed"); };
  await assert.rejects(h.api.closeApp({ requestId: id, app: "Word" }));
  h.running.get(id)!.finish({ ok: false, text: "I could not close Word." });
  await settle();
  assert.match(h.last(), /Changed: opened Chrome; closing Word: unknown/);
});

test("drafts are shown in full with their account and never described as sent (AT-07)", async (t) => {
  const h = await ready(t);
  const id = await h.say("draft it");
  await h.api.createDraft({ requestId: id, account: "work", to: "", subject: "Session", body: "Hi Ravi" });
  assert.match(h.last(), /Draft saved, not sent\nAccount: work\nTo: \[address\?\]\nSubject: Session\n\nHi Ravi/);
});

test("reports cover the asked period in Indian time", async (t) => {
  const h = await ready(t);
  h.time.now = Date.parse("2027-01-04T18:00:00Z"); // 4 January, 23:30 in India
  const id = await h.say("late request");
  h.running.get(id)!.finish();
  await settle();
  h.time.now += 60 * MINUTE; // now 5 January
  await h.say("what did you do yesterday");
  assert.match(h.last(), /4 Jan 2027: 1 request, 0 blocked[\s\S]*late request/);
});
