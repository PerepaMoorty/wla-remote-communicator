import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { configSchema, dataFolders } from "@wla/shared";
import { guardFor } from "../../packages/agent/src/guard.ts";
import { openIndex } from "../../packages/agent/src/indexer.ts";
import { checkInputs, JobFiles } from "../../packages/agent/src/job-files.ts";
import { buildTools } from "../../packages/agent/src/tools.ts";
import { checkWebAddress } from "../../packages/agent/src/web.ts";
import { testFolder } from "../helpers.ts";

/** The agent's real tools, hook and index. Control is a stand-in that records what it is asked. */
async function setUp(t: TestContext) {
  let close = () => {};
  t.after(() => close());
  const root = testFolder(t);
  const documents = join(root, "Documents");
  mkdirSync(join(documents, "Bank"), { recursive: true });
  writeFileSync(join(documents, "notes.txt"), "plain notes");
  writeFileSync(join(documents, "keys.txt"), "password: Tr0ub4dor&3xyz");
  writeFileSync(join(documents, "run.bat"), "echo hi");
  writeFileSync(join(documents, "Bank", "statement.txt"), "secret balance");
  symlinkSync(join(documents, "Bank"), join(documents, "shortcut"), "junction");
  const folders = dataFolders(join(root, "data"));
  mkdirSync(folders.agent, { recursive: true });
  const config = configSchema.parse({ allowedRoots: [documents], outputFolder: join(documents, "Agent Output"), securedPaths: [join(documents, "Bank")] });
  // Text extraction is tested on its own; here the files are plain text
  const worker: any = { extractText: async (path: string) => ({ text: readFileSync(path, "utf8") }) };
  const index = openIndex({ file: join(folders.agent, "index.db"), config, worker });
  close = () => index.close();
  await index.scanNames();
  await index.indexContents();
  const calls: { method: string; params: any }[] = [];
  const answers: Record<string, any> = { webAllowed: { approved: true, comment: null }, findTools: [] };
  const control: any = new Proxy({}, { get: (_, method: string) => async (params: any) => {
    calls.push({ method, params });
    if (answers[method] instanceof Error) throw answers[method];
    return answers[method];
  } });
  const files = new JobFiles(folders.jobs, "REQ1", index);
  const tools = buildTools({ requestId: "REQ1", config, folders, control, index, worker, files, coder: {} as any, progress: { route: "builtin", tokens: 0, notes: [] } });
  const guard = guardFor(control, "REQ1", tools);
  /** What Claude experiences: the hook first, then the tool. */
  const use = async (name: string, input: any = {}) => { await guard(name, input); return tools.find((tool) => tool.name === name)!.run(input); };
  const id = (name: string) => String((index.db.prepare("SELECT id FROM files WHERE name = ?").get(name) as { id: number } | undefined)?.id);
  return { documents, folders, index, calls, answers, files, tools, guard, use, id, methods: () => calls.map(({ method }) => method) };
}

test("every step is logged before it runs, and not run if the log entry was not saved (AT-17, SR-04, AR-03)", async (t) => {
  const h = await setUp(t);
  assert.match(await h.use("read_file_text", { file: h.id("notes.txt"), part: 1 }), /plain notes/);
  assert.deepEqual(h.methods(), ["intent", "privateRead"]);
  assert.equal(h.calls[0]!.params.target, join(h.documents, "notes.txt"), "the log shows the real path");
  h.answers.intent = new Error("control is not running");
  await assert.rejects(h.use("read_file_text", { file: h.id("notes.txt"), part: 1 }), /not running/);
});

test("secured files cannot be found, read, sent or opened, and get the same answer as files that do not exist (AT-11)", async (t) => {
  const h = await setUp(t);
  assert.equal(await h.use("search_files", { name: "statement" }), "No matches.");
  assert.equal(await h.use("search_files", { text: "secret balance" }), "No matches.");
  assert.equal(h.id("statement.txt"), "undefined", "not in the index, also not through the shortcut");
  // An entry that was there before the folder was secured
  const { lastInsertRowid } = h.index.db.prepare("INSERT INTO files (path, name, folder, type, size, modified, tries) VALUES (?, 'statement.txt', ?, '.txt', 1, 1, 0)")
    .run(join(h.documents, "Bank", "statement.txt"), join(h.documents, "Bank"));
  const secured = await h.use("read_file_text", { file: String(lastInsertRowid), part: 1 }).catch((error) => error.message);
  const missing = await h.use("read_file_text", { file: "999999", part: 1 }).catch((error) => error.message);
  assert.equal(secured.replace(String(lastInsertRowid), "#"), missing.replace("999999", "#"));
  for (const [name, input] of [["send_file", { files: [String(lastInsertRowid)] }], ["open_item", { file: String(lastInsertRowid) }], ["run_tool", { name: "x", inputs: {}, files: { a: [String(lastInsertRowid)] } }]] as const) {
    await assert.rejects(h.use(name, input), /There is no file/);
  }
  assert.equal(h.calls.filter(({ method }) => method === "blocked").length, 5);
});

test("a path instead of an ID is refused", async (t) => {
  const h = await setUp(t);
  for (const file of [join(h.documents, "notes.txt"), "../notes.txt", "C:\\Windows\\win.ini", "1; DROP TABLE files", "", "r1"]) {
    await assert.rejects(h.use("read_file_text", { file, part: 1 }), /There is no file/);
  }
});

test("a file with a password in it is not sent (ST-05)", async (t) => {
  const h = await setUp(t);
  await assert.rejects(h.use("send_file", { files: [h.id("keys.txt")] }), /contains a password or key/);
  assert.ok(!h.methods().includes("sendFile"));
  assert.doesNotMatch(await h.use("read_file_text", { file: h.id("keys.txt"), part: 1 }), /Tr0ub4dor/);
  await h.use("send_file", { files: [h.id("notes.txt")] });
  const { outboxFile } = h.calls.find(({ method }) => method === "sendFile")!.params;
  assert.ok(outboxFile.startsWith(h.folders.outbox) && existsSync(outboxFile));
});

test("programs are not opened, and results cannot be saved as programs (AT-14)", async (t) => {
  const h = await setUp(t);
  await assert.rejects(h.use("open_item", { file: h.id("run.bat") }), /cannot be opened/);
  h.files.addResults([{ name: "a.txt", path: join(h.documents, "notes.txt"), size: 1 }]);
  await assert.rejects(h.use("save_result", { result: "r1", name: "a.bat" }), /cannot be saved/);
  await assert.rejects(h.use("save_result", { result: h.id("notes.txt") }), /Only result files/);
  await assert.rejects(h.use("save_result", { result: "r1", folder: "Nowhere" }), /no folder called/);
});

test("the web: asked before the log entry, refused if I say no, and never a local address (SR-15)", async (t) => {
  const h = await setUp(t);
  await h.guard("WebSearch", { query: "weather" });
  assert.deepEqual(h.methods(), ["webAllowed", "intent"]);
  h.answers.webAllowed = { approved: false, comment: "use another site" };
  await assert.rejects(h.guard("WebFetch", { url: "https://example.com/?q=private" }), /did not allow this and wrote: use another site/);
  for (const url of ["http://localhost:8080", "http://127.0.0.1/", "http://2130706433/", "http://[::1]/", "http://192.168.1.1/", "http://router/", "http://printer.local/", "file:///C:/x", "ftp://example.com", "https://a:b@example.com", "nonsense"]) {
    assert.throws(() => checkWebAddress(url), /web address/i, url);
  }
  assert.equal(checkWebAddress("https://example.com/a?b=c"), "https://example.com/a?b=c");
});

test("unknown tools are refused by the hook", async (t) => {
  const h = await setUp(t);
  for (const name of ["Bash", "Read", "Write", "send_email"]) await assert.rejects(h.guard(name, {}), /does not exist/);
});

test("code is written only after the saved tools were searched", async (t) => {
  const h = await setUp(t);
  await assert.rejects(h.guard("run_code", { task: "x", files: [] }), /find_tools first/);
  await h.use("find_tools", { query: "x" });
  await h.guard("run_code", { task: "x", files: [h.id("notes.txt")] });
});

test("jobs get copies: same dates, separate names, and the original stays untouched (SR-12)", async (t) => {
  const h = await setUp(t);
  const job = h.files.newJob();
  const id = h.id("notes.txt");
  h.files.addResults([{ name: "notes.txt", path: join(h.documents, "keys.txt"), size: 1 }]);
  assert.deepEqual(await h.files.fill(job, { a: 1 }, { docs: [id, "r1"] }), { docs: ["in/notes.txt", "in/notes (2).txt"] });
  writeFileSync(join(job, "in", "notes.txt"), "changed by a program");
  assert.equal(readFileSync(join(h.documents, "notes.txt"), "utf8"), "plain notes");
  assert.deepEqual(JSON.parse(readFileSync(join(job, "input.json"), "utf8")).inputs, { a: 1 });
  await h.files.fill(job, {}, { docs: [id] });
  assert.deepEqual(readdirSync(join(job, "in")), ["notes.txt"], "every run starts with fresh copies");
  assert.throws(() => new JobFiles(h.folders.jobs, "..", h.index), /Unusable/);
});

test("inputs for a saved tool are checked against what it declares", () => {
  const declared = { pdfs: { type: "file[]", accept: [".pdf"], min: 2 }, order: { type: "string", enum: ["name", "date"], default: "name" }, note: { type: "string", optional: true } } as const;
  const check = (inputs: any, files: any) => checkInputs(declared as any, inputs, files, (id) => id);
  assert.deepEqual(check({}, { pdfs: ["a.pdf", "B.PDF"] }), { order: "name" });
  assert.throws(() => check({}, { pdfs: ["a.pdf"] }), /at least 2/);
  assert.throws(() => check({}, { pdfs: ["a.pdf", "b.docx"] }), /accepts \.pdf/);
  assert.throws(() => check({ order: "size" }, { pdfs: ["a.pdf", "b.pdf"] }), /one of/);
  assert.throws(() => check({ other: 1 }, { pdfs: ["a.pdf", "b.pdf"] }), /no input called other/);
  assert.throws(() => check({ order: 3 }, { pdfs: ["a.pdf", "b.pdf"] }), /must be a string/);
});
