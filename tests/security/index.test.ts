import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REMOVED } from "@wla/shared";
import { search, type Query } from "../../packages/agent/src/search.ts";
import type { FileIndex } from "../../packages/agent/src/indexer.ts";
import { testFolder } from "../helpers.ts";
import { lastFirst, testConfig, testIndex, testWorker, wholeFile } from "../integration/index-helpers.ts";

const worker = testWorker(wholeFile);
const find = (index: FileIndex, query: Query) => search(index, worker, query);
const NOTHING = { matches: [], total: 0 };
const QUESTIONS: Query[] = [{ name: "walnut" }, { text: "walnut" }, { folder: "bank" }, { name: "walnut", type: "txt" }];

function setup(t: { after: (done: () => void) => void }) {
  const later = lastFirst(t);
  const root = testFolder(later);
  const [files, bank] = [join(root, "files"), join(root, "files", "Bank")];
  mkdirSync(bank, { recursive: true });
  const open = (secured: string[] = []) => testIndex(later, join(root, "index.db"), testConfig(files, { securedPaths: secured }), worker);
  return { root, files, bank, open };
}

test("secured files never enter the index, and the answer is the same as for a missing file (SR-03, AT-11)", async (t) => {
  const { files, bank, open } = setup(t);
  writeFileSync(join(bank, "walnut.txt"), "walnut account");
  mkdirSync(join(files, ".ssh"));
  writeFileSync(join(files, ".ssh", "walnut.txt"), "walnut");
  writeFileSync(join(files, "walnut.pem"), "walnut");
  const index = open([bank]);
  assert.deepEqual(await index.scanNames(), { added: 0, changed: 0, removed: 0 });
  for (const query of QUESTIONS) assert.deepEqual(await find(index, query), NOTHING);
});

test("a folder that becomes secured disappears at once, and its text leaves the database file at the next scan", async (t) => {
  const { root, bank, open } = setup(t);
  for (let i = 0; i < 3; i++) writeFileSync(join(bank, `walnut ${i}.txt`), `walnut secretphrase${i}`);
  const before = open();
  await before.scanNames();
  await before.indexContents();
  const { matches, total } = await find(before, { text: "walnut" });
  assert.equal(total, 3);
  const stored = () => readFileSync(join(root, "index.db")).toString("latin1");
  assert.match(stored(), /secretphrase/);

  const index = open([bank]);
  for (const query of QUESTIONS) assert.deepEqual(await find(index, query), NOTHING);
  assert.equal(index.file(matches[0]!.id), null);
  assert.equal((await index.scanNames()).removed, 3);
  assert.doesNotMatch(stored(), /secretphrase|walnut|Bank/i);
});

test("a file moved into a secured folder is refused before and after the next scan (ST-04)", async (t) => {
  const { files, bank, open } = setup(t);
  writeFileSync(join(files, "walnut.txt"), "walnut");
  const index = open([bank]);
  await index.scanNames();
  await index.indexContents();
  const { id } = (await find(index, { name: "walnut" })).matches[0]!;
  renameSync(join(files, "walnut.txt"), join(bank, "walnut.txt"));
  for (let scan = 0; scan < 2; scan++) {
    assert.equal(index.file(id), null);
    for (const query of QUESTIONS) assert.deepEqual(await find(index, query), NOTHING);
    await index.scanNames();
  }
});

test("links to secured data are not followed, even when a folder is swapped for one after the scan (ST-03)", async (t) => {
  const { root, files, bank, open } = setup(t);
  writeFileSync(join(bank, "walnut.txt"), "walnut");
  symlinkSync(bank, join(files, "Holiday"), "junction");
  writeFileSync(join(files, "walnut.lnk"), "shortcut");
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "walnut.txt"), "walnut");
  symlinkSync(outside, join(files, "Outside"), "junction");
  const index = open([bank]);
  assert.equal((await index.scanNames()).added, 0);

  mkdirSync(join(files, "Trip"));
  writeFileSync(join(files, "Trip", "walnut.txt"), "ordinary");
  await index.scanNames();
  const { id } = (await find(index, { name: "walnut" })).matches[0]!;
  renameSync(join(files, "Trip"), join(files, "Old trip"));
  symlinkSync(bank, join(files, "Trip"), "junction");
  assert.equal(index.file(id), null);
  assert.deepEqual(await find(index, { name: "walnut" }), NOTHING);
  assert.deepEqual(await index.indexContents(), { done: 0, left: 1 }, "the text behind the link must not be read");
});

test("secrets inside ordinary files are not stored or shown (SR-11, ST-05)", async (t) => {
  const { root, files, open } = setup(t);
  const key = "sk-ant-" + "a1B2".repeat(10);
  writeFileSync(join(files, "notes.txt"), `Weather service login. password: hunter2hunter2\nkey ${key} for the weather service`);
  const index = open();
  await index.scanNames();
  await index.indexContents();
  const { matches } = await find(index, { text: "weather service" });
  assert.ok(matches[0]!.excerpt!.includes(REMOVED));
  assert.doesNotMatch(readFileSync(join(root, "index.db")).toString("latin1"), /hunter2|a1b2a1b2/i);
  assert.deepEqual(await find(index, { text: "hunter2hunter2" }), NOTHING);
});
