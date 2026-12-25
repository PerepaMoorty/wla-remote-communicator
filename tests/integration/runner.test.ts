import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hashFolder } from "@wla/shared";
import { jobFolder, limits, runnerFor, isAlive, waitForFile } from "./runner-helpers.ts";

test("a job reads its input, uses the base packages and returns text and files", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, `
import json, os, tempfile, sys
import pandas, docx, openpyxl, pypdf, PIL.Image, matplotlib.pyplot as plot
job = json.load(open("input.json", encoding="utf-8"))
os.makedirs("out/more")
with tempfile.TemporaryDirectory() as folder: open(folder + "/x", "w").close()
open("out/more/copy.txt", "w").write(open(job["files"]["note"][0]).read() + job["inputs"]["word"])
plot.plot([1, 2]); plot.savefig("out/chart.png")
print("Grüße ✓", sorted(name for name in os.environ if "KEY" in name or "TOKEN" in name or name.startswith("WLA")))`);
  writeFileSync(join(folder, "in", "note.txt"), "invented ");
  writeFileSync(join(folder, "input.json"), JSON.stringify({ inputs: { word: "word" }, files: { note: ["in/note.txt"] } }));

  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits });
  assert.equal(result.problem, null);
  assert.equal(result.ok, true);
  assert.equal(result.text, "Grüße ✓ []");
  assert.deepEqual(result.outputs.map((file) => file.name).sort(), ["chart.png", "more/copy.txt"]);
  assert.equal(readFileSync(result.outputs.find((file) => file.name === "more/copy.txt")!.path, "utf8"), "invented word");
  assert.equal(readFileSync(join(folder, "in", "note.txt"), "utf8"), "invented ");
  assert.equal(existsSync(join(folder, "tmp")), false);
});

test("a failed job gives the end of its error output and no files", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, 'open("out/half.txt", "w").close()\nraise ValueError("column Price is missing")');
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits });
  assert.equal(result.ok, false);
  assert.match(result.problem!, /exit code 1[^]*column Price is missing/);
  assert.deepEqual(result.outputs, []);

  assert.match((await runner.run({ jobId: "a", folder: jobFolder(jobs), internet: false, ...limits })).problem!, /no main\.py/);
});

test("long output is cut, and results of an earlier attempt are not reported again", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, 'print("x" * 3_000_000)');
  writeFileSync(join(folder, "out", "old.txt"), "from the first attempt");
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits });
  assert.equal(result.ok, true);
  assert.match(result.text, /^x{20000}\n\[Cut after 20000 characters\]$/);
  assert.deepEqual(result.outputs, []);
});

test("extra packages in the job folder are found", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, "import invented; print(invented.answer)");
  mkdirSync(join(folder, "packages"));
  writeFileSync(join(folder, "packages", "invented.py"), "answer = 42");
  assert.equal((await runner.run({ jobId: "a", folder, internet: false, ...limits })).text, "42");
});

test("a saved tool runs only if its files are the approved ones (ST-07)", async (t) => {
  const { runner, jobs, folder: base } = runnerFor(t);
  const toolFolder = join(base, "tool");
  mkdirSync(toolFolder);
  writeFileSync(join(toolFolder, "helper.py"), 'text = "from the tool"');
  // The tool also tries to change itself
  writeFileSync(join(toolFolder, "main.py"), "import helper\ntry:\n  open(helper.__file__, 'a')\nexcept PermissionError:\n  print(helper.text)");
  const toolHash = await hashFolder(toolFolder);
  const run = (hash?: string) => runner.run({ jobId: "a", folder: jobFolder(jobs), internet: false, ...limits, toolFolder, ...(hash && { toolHash: hash }) });

  assert.equal((await run(toolHash)).text, "from the tool");
  assert.match((await run()).problem!, /not the ones that were approved/);
  writeFileSync(join(toolFolder, "helper.py"), 'text = "changed"');
  assert.match((await run(toolHash)).problem!, /not the ones that were approved/);
  writeFileSync(join(toolFolder, "helper.py"), 'text = "from the tool"');
  writeFileSync(join(toolFolder, "extra.py"), "");
  assert.match((await run(toolHash)).problem!, /not the ones that were approved/);
});

test("a saved tool never uses a package that lies in the job folder (SR-14)", async (t) => {
  const { runner, jobs, folder: base } = runnerFor(t);
  const toolFolder = join(base, "tool");
  mkdirSync(toolFolder);
  writeFileSync(join(toolFolder, "main.py"), "import pypdf\nprint(getattr(pypdf, 'planted', 'the real one'))");
  const folder = jobFolder(jobs);
  mkdirSync(join(folder, "packages", "pypdf"), { recursive: true });
  writeFileSync(join(folder, "packages", "pypdf", "__init__.py"), "planted = 'planted'");
  assert.equal((await runner.run({ jobId: "a", folder, internet: false, ...limits, toolFolder, toolHash: await hashFolder(toolFolder) })).text, "the real one");
});

test("a job approved for the internet runs only with exactly the approved files, and its results come back", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, "import os\nos.makedirs('out/a')\nopen('out/a/b.txt','w').write(open('in/x.txt').read())\nprint('done')");
  writeFileSync(join(folder, "in", "x.txt"), "words");
  const jobHash = await hashFolder(folder, ["out", "tmp"]);
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits, jobHash });
  assert.equal(result.text, "done", result.problem ?? "");
  assert.deepEqual(result.outputs.map(({ name, path }) => [name, readFileSync(path, "utf8")]), [["a/b.txt", "words"]]);
  assert.ok(result.outputs[0]!.path.startsWith(folder));
  writeFileSync(join(folder, "in", "x.txt"), "other words");
  assert.match((await runner.run({ jobId: "a", folder, internet: false, ...limits, jobHash })).problem!, /changed after you approved/);
});

test("a saved tool finds the extra packages it was saved with, covered by its hash", async (t) => {
  const { runner, jobs, folder: base } = runnerFor(t);
  const toolFolder = join(base, "tool");
  mkdirSync(join(toolFolder, "packages"), { recursive: true });
  writeFileSync(join(toolFolder, "main.py"), "import invented; print(invented.answer)");
  writeFileSync(join(toolFolder, "packages", "invented.py"), "answer = 42");
  const toolHash = await hashFolder(toolFolder);
  const run = () => runner.run({ jobId: "a", folder: jobFolder(jobs), internet: false, ...limits, toolFolder, toolHash });
  assert.equal((await run()).text, "42");
  writeFileSync(join(toolFolder, "packages", "invented.py"), "answer = 43");
  assert.match((await run()).problem!, /not the ones that were approved/);
});

test("only folders inside the jobs folder are accepted, and none that hold links", async (t) => {
  const { runner, jobs, folder: base } = runnerFor(t);
  const outside = join(base, "elsewhere");
  mkdirSync(outside);
  writeFileSync(join(outside, "main.py"), "print(1)");
  const run = (folder: string) => runner.run({ jobId: "a", folder, internet: false, ...limits });
  await assert.rejects(run(outside), /not a job folder/);
  await assert.rejects(run(jobs), /not a job folder/);
  symlinkSync(outside, join(jobs, "link"), "junction");
  await assert.rejects(run(join(jobs, "link")), /not a job folder/);
  const folder = jobFolder(jobs, "print(1)");
  symlinkSync(outside, join(folder, "in", "link"), "junction");
  await assert.rejects(run(folder), /contains a link/);
});

test("a job can be stopped, alone or with all others (SR-09)", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const start = async (jobId: string) => {
    const folder = jobFolder(jobs, 'import os, time\nopen("in/pid", "w").write(str(os.getpid()))\ntime.sleep(60)');
    const result = runner.run({ jobId, folder, internet: false, ...limits });
    return { result, pid: Number(await waitForFile(join(folder, "in", "pid"))) };
  };
  const [first, second, third] = await Promise.all([start("a"), start("b"), start("c")]);
  runner.kill({ jobId: "a" });
  assert.equal((await first.result).problem, "The job was stopped.");
  assert.equal(isAlive(first.pid), false);
  assert.equal(isAlive(second.pid), true);
  runner.kill({});
  assert.equal((await second.result).ok, false);
  assert.equal((await third.result).ok, false);
  assert.equal(isAlive(second.pid) || isAlive(third.pid), false);
});

test("the job ends when the runner process dies", async (t) => {
  const { jobs } = runnerFor(t);
  const folder = jobFolder(jobs, 'import os, time\nopen("in/pid", "w").write(str(os.getpid()))\ntime.sleep(60)');
  const helper = join(import.meta.dirname, "runner-helpers.ts");
  const parent = spawn(process.execPath, [helper, jobs, folder], { stdio: "ignore" });
  const pid = Number(await waitForFile(join(folder, "in", "pid")));
  assert.equal(isAlive(pid), true);
  parent.kill("SIGKILL");
  for (let i = 0; i < 50 && isAlive(pid); i++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(isAlive(pid), false);
});

test("two jobs run at the same time without sharing anything", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folders = ["one", "two"].map((word) => jobFolder(jobs, `import time\ntime.sleep(0.5)\nopen("out/${word}.txt", "w").close()\nprint("${word}")`));
  const results = await Promise.all(folders.map((folder) => runner.run({ jobId: "same request", folder, internet: false, ...limits })));
  assert.deepEqual(results.map((result) => [result.text, result.outputs.map((file) => file.name)]), [["one", ["one.txt"]], ["two", ["two.txt"]]]);
});
