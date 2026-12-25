import assert from "node:assert/strict";
import { copyFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { hashFile, hashFolder, manifestSchema, type JobResult } from "@wla/shared";
import { testFolder } from "../helpers.ts";
import { jobFolder, runnerFor } from "./runner-helpers.ts";

const TOOLS = join(import.meta.dirname, "..", "..", "starter-tools");
const names = readdirSync(TOOLS);
const limits = { minutes: 2, memoryGB: 4, diskGB: 2 };
type Example = { inputs: Record<string, unknown>; files: Record<string, string[]>; expect: { outputs: string[]; text?: string } };
const example = (name: string): Example => JSON.parse(readFileSync(join(TOOLS, name, "test", "test.json"), "utf8"));

/** Runs a starter tool the way control does: a copy of the files, the approved hash, no internet. */
async function runTool(t: TestContext, name: string, inputs: object, files: Record<string, string[]>): Promise<JobResult> {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs);
  const copies: Record<string, string[]> = {};
  for (const [input, paths] of Object.entries(files)) {
    copies[input] = paths.map((path) => (copyFileSync(path, join(folder, "in", basename(path))), `in/${basename(path)}`));
  }
  writeFileSync(join(folder, "input.json"), JSON.stringify({ inputs, files: copies }));
  const toolFolder = join(TOOLS, name);
  const before = await Promise.all(Object.values(files).flat().map(hashFile));
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits, toolFolder, toolHash: await hashFolder(toolFolder) });
  assert.deepEqual(await Promise.all(Object.values(files).flat().map(hashFile)), before, "the originals changed"); // FR-30
  return result;
}

async function runExample(t: TestContext, name: string, inputs?: object): Promise<JobResult> {
  const { files, ...rest } = example(name);
  const paths = Object.fromEntries(Object.entries(files).map(([input, list]) => [input, list.map((file) => join(TOOLS, name, "test", file))]));
  return runTool(t, name, inputs ?? rest.inputs, paths);
}

/** Reads results back with the base packages, in the container, and returns what the code prints as JSON. */
async function inspect(t: TestContext, outputs: JobResult["outputs"], code: string): Promise<any> {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, `import json, os\nfiles = sorted("in/" + name for name in os.listdir("in"))\n${code}`);
  for (const output of outputs) copyFileSync(output.path, join(folder, "in", basename(output.name)));
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits });
  assert.equal(result.problem, null);
  return JSON.parse(result.text);
}
const PDF_TEXT = "import pypdf\nprint(json.dumps([[page.extract_text().strip() for page in pypdf.PdfReader(file).pages] for file in files]))";

describe("starter tools", { concurrency: 4 }, () => {
  test("there are six starter tools with a valid description", () => {
    assert.deepEqual(names, ["convert-images", "excel-to-csv", "merge-pdfs", "split-pdf", "word-to-pdf", "zip-files"]);
    for (const name of names) {
      const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(TOOLS, name, "tool.json"), "utf8")));
      assert.equal(manifest.name, name);
      assert.equal(manifest.internet, false);
      assert.ok(Object.keys({ ...example(name).inputs, ...example(name).files }).every((input) => input in manifest.inputs));
    }
  });

  for (const name of names) {
    test(`${name}: its own example gives the expected result`, async (t) => {
      const { expect } = example(name);
      const result = await runExample(t, name);
      assert.equal(result.problem, null);
      assert.deepEqual(result.outputs.map((file) => file.name).sort(), expect.outputs);
      assert.ok(result.outputs.every((file) => file.size > 0));
      if (expect.text) assert.ok(result.text.includes(expect.text), result.text);
      assert.ok(result.text.length < 150 && !result.text.includes("\n"));
    });
  }

  test("word-to-pdf keeps text and tables, and converts several documents of different types", async (t) => {
    const notes = join(testFolder(t), "notes.rtf");
    writeFileSync(notes, "{\\rtf1 An invented note.}");
    const result = await runTool(t, "word-to-pdf", {}, { files: [join(TOOLS, "word-to-pdf", "test", "lanterns.docx"), notes] });
    assert.equal(result.text, "Converted 2 documents to PDF.");
    const [lanterns, note] = await inspect(t, result.outputs, PDF_TEXT);
    assert.equal(lanterns.length, 1);
    assert.match(lanterns[0], /Lantern report\s+Blue lanterns sell for 42 rupees each\.\s+Item\s+Price\s+Lantern\s+42/);
    assert.deepEqual(note, ["An invented note."]);
  });

  test("word-to-pdf reports a damaged document instead of waiting for an answer", async (t) => {
    const damaged = join(testFolder(t), "damaged.docx");
    writeFileSync(damaged, Buffer.from("504b0304aabbccddeeff00112233", "hex"));
    assert.match((await runTool(t, "word-to-pdf", {}, { files: [damaged] })).problem!, /damaged\.docx could not be opened/);
  });

  test("merge-pdfs follows the order asked for, and part 2 comes before part 10", async (t) => {
    assert.deepEqual(await inspect(t, (await runExample(t, "merge-pdfs")).outputs, PDF_TEXT), [["Second part", "Tenth part"]]);
    assert.deepEqual(await inspect(t, (await runExample(t, "merge-pdfs", { order: "given" })).outputs, PDF_TEXT), [["Tenth part", "Second part"]]);
  });

  test("split-pdf takes out the right pages, or refuses a page that does not exist", async (t) => {
    assert.deepEqual(await inspect(t, (await runExample(t, "split-pdf")).outputs, PDF_TEXT), [["Page one"], ["Page two", "Page three"]]);
    assert.deepEqual(await inspect(t, (await runExample(t, "split-pdf", {})).outputs, PDF_TEXT), [["Page one"], ["Page two"], ["Page three"]]);
    assert.match((await runExample(t, "split-pdf", { pages: "2-9" })).problem!, /has pages 1 to 3/);
    assert.match((await runExample(t, "split-pdf", { pages: "two" })).problem!, /not a page or a range/);
  });

  test("convert-images keeps shape and colours, turns transparent parts white and never enlarges", async (t) => {
    const look = `
from PIL import Image
image = Image.open(files[0]).convert("RGB")
near = lambda pixel: [round(value / 25) * 25 for value in pixel]
print(json.dumps([Image.open(files[0]).format, image.size, near(image.getpixel((image.width // 4, 5))), near(image.getpixel((image.width * 3 // 4, 5)))]))`;
    assert.deepEqual(await inspect(t, (await runExample(t, "convert-images")).outputs, look), ["JPEG", [40, 20], [200, 25, 25], [250, 250, 250]]);
    const same = await runExample(t, "convert-images", { maxWidth: 5000 });
    assert.deepEqual(same.outputs.map((file) => file.name), ["flag.png"]);
    assert.deepEqual((await inspect(t, same.outputs, look)).slice(0, 2), ["PNG", [80, 40]]);
  });

  test("excel-to-csv keeps commas, quotes, accents, dates and empty cells", async (t) => {
    const { outputs } = await runExample(t, "excel-to-csv");
    const text = (name: string) => readFileSync(outputs.find((file) => file.name === name)!.path, "utf8");
    assert.equal(text("shop - Sales.csv"), '\uFEFFItem,Sold on,Price\r\n"Blue lantern, small",2026-01-05,42.5\r\nCafé “light”,2026-01-06 14:30:00,\r\n');
    assert.equal(text("shop - Stock.csv"), "\uFEFFItem,Count\r\nLantern,7\r\n");
    assert.deepEqual((await runExample(t, "excel-to-csv", { sheet: "stock" })).outputs.map((file) => file.name), ["shop - Stock.csv"]);
    assert.match((await runExample(t, "excel-to-csv", { sheet: "Profit" })).problem!, /no sheet called "Profit".*Sales, Stock/);
  });

  test("zip-files stores every file unchanged", async (t) => {
    const { outputs } = await runExample(t, "zip-files");
    assert.deepEqual(await inspect(t, outputs, "import zipfile\narchive = zipfile.ZipFile(files[0])\nprint(json.dumps({name: archive.read(name).decode() for name in archive.namelist()}))"),
      { "one.txt": "An invented note.\n", "two.txt": "Another invented note.\n" });
  });
});
