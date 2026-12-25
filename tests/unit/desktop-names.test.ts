import assert from "node:assert/strict";
import test from "node:test";
import { matchName } from "../../packages/desktop/src/windows.ts";

const match = (wanted: string, ...names: string[]) => matchName(wanted, names, (name) => [name]);

test("finds an application by its name or by whole words of it", () => {
  const names = ["Microsoft Excel", "Microsoft Word", "WordPad", "Power BI Desktop", "Power BI", "Notepad++"];
  assert.deepEqual(match("excel", ...names), ["Microsoft Excel"]);
  assert.deepEqual(match("WORD", ...names), ["Microsoft Word"]);
  assert.deepEqual(match("powerbi", ...names), ["Power BI"], "an exact name wins over a longer one");
  assert.deepEqual(match("microsoft power bi", ...names), ["Power BI"]);
});

test("returns every candidate instead of guessing, and nothing for a poor match", () => {
  assert.deepEqual(match("microsoft", "Microsoft Excel", "Microsoft Word"), ["Microsoft Excel", "Microsoft Word"]);
  assert.deepEqual(match("word", "WordPad"), []);
  assert.deepEqual(match("notepad", "Notepad++"), []);
  for (const wanted of ["", "  ", "...", "p"]) assert.deepEqual(match(wanted, "Power BI", "Paint"), [], wanted);
});
