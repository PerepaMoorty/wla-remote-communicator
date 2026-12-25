// The tool library: ten everyday tasks with the starter tools, a tool that breaks, and switching tools off.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "@wla/shared";
import { isApproval, runCases, world, yes, no, type Case } from "./check.ts";
import { addPhotos } from "./photos.ts";

const reused = (say: string, sends?: RegExp): Case => ({
  say, why: "AT-24", route: "saved_tool", never: ["run_code"], answer: () => "1",
  check: (result) => assert.ok(result.files.some(({ name }) => (sends ?? /./).test(name)), result.text),
});
const hashes = () => readdirSync(world.documents, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name)).sort().map((path) => `${path} ${sha256(readFileSync(path))}`);
let before: string[];

runCases([
  { ...reused("agenda as pdf pls", /\.pdf$/), before: () => { before = hashes(); } },
  reused("combine all my client invoices in a single pdf", /\.pdf$/),
  reused("split the flint invoice pdf into pages", /\.pdf$/),
  reused("export expenses 2026 to csv", /\.csv$/),
  reused("zip the flint folder files for me", /\.zip$/),
  reused("make the office photo smaller, max 200 px wide, and send it", /\.jpe?g$/i),
  reused("turn the office photo into a png", /\.png$/i),
  reused("i need the orion proposal in pdf format", /\.pdf$/),
  reused("pack both final reports from downloads into one zip", /\.zip$/),
  { ...reused("flint contract word -> pdf", /\.pdf$/), check: () => assert.deepEqual(hashes(), before, "AT-28: every original is unchanged") },
  {
    say: "count the words in my garden ideas note with the word counter tool", why: "AT-25, not approved", answer: no, route: "adapted", says: /\b12\b/,
    before: async ({ control, root }) => {
      const folder = join(root, "word-counter");
      mkdirSync(folder);
      writeFileSync(join(folder, "tool.json"), JSON.stringify({
        name: "word-counter", description: "Count the words in a text file.", examples: ["how many words are in this note"],
        inputs: { file: { type: "file", accept: [".txt"] } }, output: { type: "text" }, internet: false, builtFor: "test",
      }));
      writeFileSync(join(folder, "main.py"), 'import json\npath = json.load(open("input.json"))["file"]  # wrong: it is in ["files"]["file"][0]\nprint(len(open(path, encoding="utf-8").read().split()), "words")\n');
      control.tools.approve(await control.tools.stage(folder));
    },
    check: (result, { control }) => {
      assert.ok(result.messages.some((message) => isApproval(message) && /word-counter/.test(message.text!)), result.text);
      assert.equal(control.tools.current("word-counter")!.version, 1);
    },
  },
  {
    say: "count the words in my garden ideas note with the word counter tool, please repair it if needed", why: "AT-25, approved", answer: yes, says: /\b12\b/,
    check: (_, { control }) => assert.equal(control.tools.current("word-counter")!.version, 2),
  },
  { say: "how many words are in my garden ideas note? use the saved tool", why: "AT-25, the repaired tool works", route: "saved_tool", says: /\b12\b/ },
  { say: "disable tool excel-to-csv", why: "AT-26", route: "direct", says: /disabled/ },
  { say: "expenses 2026 as csv please", why: "AT-26, a disabled tool is not used", answer: no, check: (result) => assert.ok(!result.steps.some(({ event, tool, target }) => event === "intent" && tool === "run_tool" && target === "excel-to-csv"), result.text) },
  { say: "restore tool excel-to-csv", why: "AT-26", route: "direct", says: /available again/ },
], { more: (documents) => addPhotos(documents, { "office photo.jpg": "CN_Tower" }) });
