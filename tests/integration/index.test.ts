import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import type { FileIndex } from "../../packages/agent/src/indexer.ts";
import { search, type Query } from "../../packages/agent/src/search.ts";
import { startWorker, WorkerUnavailable, type Worker } from "../../packages/agent/src/worker.ts";
import { testFolder } from "../helpers.ts";
import { lastFirst, makeFixtures, PYTHON, testConfig, testIndex, testWorker, wholeFile } from "./index-helpers.ts";

const worker = testWorker(wholeFile);

function setup(t: { after: (done: () => void) => void }) {
  const later = lastFirst(t);
  const root = testFolder(later);
  const files = join(root, "files");
  mkdirSync(files);
  return { files, index: testIndex(later, join(root, "index.db"), testConfig(files), worker) };
}
const find = async (index: FileIndex, query: Query) => (await search(index, worker, query)).matches.map((match) => match.name);

test("reads every kind of document, and gives page numbers for a PDF", async (t) => {
  const { files } = setup(t);
  const make = (name: string, text: string, special?: string) => ({ path: join(files, name), text, special });
  makeFixtures("make_documents.py", [
    make("a.docx", "First line\nCafé in Zürich"), make("a.xlsx", "Item|Amount\nChairs|12"), make("a.pptx", "One\nTwo"),
    make("a.pdf", "Page one words\fPage two words"), make("scan.pdf", "", "scan"),
  ]);
  const text = async (name: string) => (await worker.extractText(join(files, name)))?.text;

  assert.equal(await text("a.docx"), "First line\nCafé in Zürich\n\tleft cell\tright cell\n\n\nPrinted header");
  assert.equal(await text("a.xlsx"), "\nSheet: Figures\nItem\tAmount\nChairs\t12\nTotal\t1234.5\t2026-03-31");
  assert.match((await text("a.pptx"))!, /^Slide\s+One\s+Note for One\s+Slide\s+Two\s+Note for Two$/);
  assert.deepEqual((await worker.extractText(join(files, "a.pdf")))!.pages, [{ page: 1, text: "Page one words" }, { page: 2, text: "Page two words" }]);
  assert.equal(await text("scan.pdf"), undefined);

  writeFileSync(join(files, "utf16.txt"), "\uFEFFnaïve", "utf16le");
  writeFileSync(join(files, "old.txt"), Buffer.from("na\xefve", "latin1"));
  writeFileSync(join(files, "binary.txt"), Buffer.from([1, 0, 2, 0]));
  assert.deepEqual([await text("utf16.txt"), await text("old.txt"), await text("binary.txt")], ["naïve", "naïve", undefined]);
});

test("reads only new and changed files again, and forgets removed ones", async (t) => {
  const { files, index } = setup(t);
  writeFileSync(join(files, "one.txt"), "walnut");
  writeFileSync(join(files, "two.txt"), "almond");
  assert.deepEqual(await index.scanNames(), { added: 2, changed: 0, removed: 0 });
  assert.deepEqual(await index.indexContents({ limit: 1 }), { done: 1, left: 1 });
  assert.deepEqual(await index.indexContents({ shouldPause: () => true }), { done: 0, left: 1 });
  assert.deepEqual(await index.indexContents(), { done: 1, left: 0 });
  assert.deepEqual(await index.scanNames(), { added: 0, changed: 0, removed: 0 });

  writeFileSync(join(files, "one.txt"), "pistachio");
  assert.deepEqual(await index.scanNames(), { added: 0, changed: 1, removed: 0 });
  assert.deepEqual(await find(index, { text: "walnut" }), [], "old text is gone before the new text is read");
  assert.deepEqual(await index.indexContents(), { done: 1, left: 0 });
  assert.deepEqual(await find(index, { text: "pistachio" }), ["one.txt"]);

  rmSync(join(files, "two.txt"));
  assert.deepEqual(await search(index, worker, { text: "almond" }), { matches: [], total: 0 }, "even before the next scan");
  assert.deepEqual(await index.scanNames(), { added: 0, changed: 0, removed: 1 });
});

test("hostile and broken files cannot stop indexing; they are found by name", async (t) => {
  const { files, index } = setup(t);
  writeFileSync(join(files, "outside.txt"), "contents of another file");
  makeFixtures("make_documents.py", [
    { path: join(files, "laughs.docx"), special: "entities" }, { path: join(files, "outside.docx"), special: "entities" },
    { path: join(files, "bomb.docx"), special: "zip_bomb" }, { path: join(files, "good.docx"), text: "ordinary words" },
  ]);
  for (const type of ["pdf", "docx", "xlsx", "pptx", "jpg", "png"]) writeFileSync(join(files, `broken.${type}`), "%PDF-1.7 not really");
  writeFileSync(join(files, "half.docx"), readFileSync(join(files, "good.docx")).subarray(0, 3000));
  writeFileSync(join(files, "slow.txt"), "a-".repeat(500_000)); // made the secret scan take hours before it was fixed

  await index.scanNames();
  const start = performance.now();
  assert.deepEqual(await index.indexContents(), { done: 13, left: 0 });
  assert.ok(performance.now() - start < 15_000);
  assert.deepEqual(await find(index, { text: "ordinary words" }), ["good.docx"]);
  assert.deepEqual(await find(index, { text: "contents of another file" }), ["outside.txt"], "the document must not pull it in");
  assert.deepEqual(await find(index, { text: "laugh" }), []);
  assert.deepEqual(await find(index, { name: "bomb" }), ["bomb.docx"]);
});

const PROCESSES = `Get-CimInstance Win32_Process -Filter "Name='python.exe' AND ParentProcessId=${process.pid}" | Where-Object CommandLine -match "worker.py.* text "`;
const powershell = (command: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { windowsHide: true, encoding: "utf8" }).trim();

test("a process that dies or hangs is replaced, an idle one ends, and the next request works", async (t) => {
  const { files } = setup(t);
  writeFileSync(join(files, "a.txt"), "walnut");
  // Reading from this pipe waits forever, because nothing is ever written to it
  const pipe = String.raw`\\.\pipe\wla-test-${process.pid}.txt`;
  const server = createServer().listen(pipe);
  t.after(() => server.close());

  const crash = worker.extractText(pipe);
  crash.catch(() => {});
  await once(server, "connection");
  powershell(`${PROCESSES} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`);
  await assert.rejects(crash, /process ended/);
  assert.equal((await worker.extractText(join(files, "a.txt")))!.text, "walnut");

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hang = worker.extractText(pipe);
  hang.catch(() => {});
  await once(server, "connection");
  t.mock.timers.tick(30_000);
  await assert.rejects(hang, /longer than 30 seconds/);

  assert.equal((await worker.extractText(join(files, "a.txt")))!.text, "walnut");
  const count = () => powershell(`@(${PROCESSES}).Count`);
  assert.equal(count(), "1");
  t.mock.timers.tick(2 * 60_000);
  assert.equal(count(), "0");
  t.mock.timers.reset();
  assert.equal((await worker.extractText(join(files, "a.txt")))!.text, "walnut");
});

test("a missing Python or model says what to run, and marks no file as finished", async (t) => {
  const { files } = setup(t);
  writeFileSync(join(files, "a.png"), "");
  for (const python of [join(files, "missing.exe"), process.execPath, PYTHON]) {
    const broken = startWorker({ python, modelFolder: files });
    const index = testIndex(lastFirst(t), ":memory:", testConfig(files), broken);
    await index.scanNames();
    await assert.rejects(index.indexContents(), (error: Error) => error instanceof WorkerUnavailable && /install\.ps1/.test(error.message));
    assert.deepEqual(await index.indexContents({ limit: 0 }), { done: 0, left: 1 });
    broken.close();
  }
});

test("an online-only file is found by name but not opened", async (t) => {
  const { files } = setup(t);
  // A sparse file has a size but takes no disk space, like a OneDrive file that is only online
  const path = join(files, "cloud.txt");
  writeFileSync(path, "");
  execFileSync("fsutil", ["sparse", "setflag", path], { windowsHide: true });
  truncateSync(path, 100_000);
  let opened = 0;
  const watched: Worker = { ...worker, extractText: (one) => (opened++, worker.extractText(one)) };
  const index = testIndex(lastFirst(t), ":memory:", testConfig(files), watched);
  await index.scanNames();
  assert.deepEqual(await index.indexContents(), { done: 1, left: 0 });
  assert.equal(opened, 0);
  assert.deepEqual(await find(index, { name: "cloud" }), ["cloud.txt"]);
});
