import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isInside, isRunnableType, pathRules } from "@wla/shared";
import { testFolder } from "../helpers.ts";

test("allows ordinary files and refuses secured ones", (t) => {
  const root = testFolder(t);
  for (const folder of ["docs", "docs/.ssh", "docs/private", "other"]) mkdirSync(join(root, folder));
  const files = ["docs/note.txt", "docs/.env", "docs/.env.local", "docs/.ssh/config", "docs/server.PEM", "docs/private/bank.pdf", "docs/my-credentials-2.json", "other/x.txt"];
  for (const file of files) writeFileSync(join(root, file), "x");
  const rules = pathRules({ allowedRoots: [join(root, "docs")], outputFolder: join(root, "docs", "Agent Output"), securedPaths: [join(root, "docs", "private")], securedPatterns: ["*.secret"] });

  assert.ok("path" in rules.check(join(root, "docs/note.txt")));
  assert.ok("path" in rules.check(join(root, "docs/Agent Output/new.txt")), "a new file in the output folder");
  for (const file of ["docs/.env", "docs/.env.local", "docs/.ssh/config", "docs/.ssh/new", "docs/server.PEM", "docs/private/bank.pdf", "docs/PRIVATE/bank.pdf", "docs/my-credentials-2.json", "docs/a.secret"]) {
    assert.deepEqual(rules.check(join(root, file)), { refused: "secured" }, file);
  }
  for (const path of ["other/x.txt", "docs/../other/x.txt"]) assert.ok("refused" in rules.check(join(root, path)), path);
  for (const path of ["\\\\server\\share\\a.txt", "\\\\?\\C:\\a.txt", "\\\\.\\C:", join(root, "docs/note.txt:hidden")]) {
    assert.deepEqual(rules.check(path), { refused: "unsupported path" }, path);
  }
});

test("follows folder links to where they really lead", (t) => {
  const root = testFolder(t);
  for (const folder of ["docs", "secured"]) mkdirSync(join(root, folder));
  writeFileSync(join(root, "secured", "key.txt"), "x");
  symlinkSync(join(root, "secured"), join(root, "docs", "shortcut"), "junction");
  const rules = pathRules({ allowedRoots: [join(root, "docs")], outputFolder: join(root, "docs"), securedPaths: [join(root, "secured")], securedPatterns: [] });
  assert.deepEqual(rules.check(join(root, "docs", "shortcut", "key.txt")), { refused: "secured" });
  assert.deepEqual(rules.check(join(root, "docs", "shortcut", "new.txt")), { refused: "secured" });
});

test("a similar folder name is not inside", () => {
  assert.equal(isInside("C:\\Docs2\\a.txt", "C:\\Docs"), false);
  assert.equal(isInside("c:\\docs\\A.txt", "C:\\Docs"), true);
  assert.equal(isInside("C:\\x", "C:\\"), true);
});

test("knows which file types can run code", () => {
  for (const name of ["a.exe", "a.BAT", "a.pdf.ps1", "a.lnk", "a.cmd ", "a.vbs.", "macro.xlsm"]) assert.equal(isRunnableType(name), true, name);
  for (const name of ["a.pdf", "a.docx", "photo.jpg", "notes.txt"]) assert.equal(isRunnableType(name), false, name);
});
