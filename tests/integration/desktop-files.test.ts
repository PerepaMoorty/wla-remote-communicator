import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { configSchema, createKeys, dataFolders, listen, pipePath, sha256, type Connection } from "@wla/shared";
import { fileHandlers } from "../../packages/desktop/src/files.ts";
import { testFolder } from "../helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function setUp(t: TestContext) {
  const root = testFolder(t);
  const docs = join(root, "docs");
  const folders = dataFolders(join(root, "data"));
  for (const folder of [docs, join(docs, "private"), join(root, "elsewhere"), folders.jobs]) mkdirSync(folder, { recursive: true });
  const config = configSchema.parse({ allowedRoots: [docs], outputFolder: join(docs, "Agent Output"), securedPaths: [join(docs, "private")] });
  const file = (path: string, text: string) => (writeFileSync(path, text), path);
  const start = () => fileHandlers(config, folders);
  const note = file(join(docs, "note.txt"), "old");
  const replica = file(join(folders.jobs, "note.txt"), "new");
  const files = start();
  const replace = (change: Partial<Parameters<typeof files.handlers.replace>[0]> = {}) =>
    files.handlers.replace({ original: note, originalSha256: sha256("old"), replica, replicaSha256: sha256("new"), ...change });
  const records = () => readdirSync(folders.backups).filter((name) => /^\S+\.json$/.test(name)).sort()
    .map((name) => ({ file: join(folders.backups, name), ...JSON.parse(readFileSync(join(folders.backups, name), "utf8")) }));
  return { root, docs, folders, file, start, note, replica, files, replace, records };
}
const read = (path: string) => readFileSync(path, "utf8");

test("replaces a file, keeps a backup and restores the exact original", async (t) => {
  const { docs, note, files, replace } = setUp(t);
  const result = await replace();
  assert.equal(result.done, true, result.message);
  assert.equal(read(note), "new");
  assert.equal(read(result.backup!), "old");
  assert.match((await files.handlers.undo()).message, /^Restored the earlier version of note\.txt\.$/);
  assert.equal(read(note), "old");
  assert.deepEqual(readdirSync(docs).sort(), ["note.txt", "private"], "no temporary files are left");
});

test("undo goes back one replacement at a time, then says there is nothing left", async (t) => {
  const { folders, file, note, files, replace } = setUp(t);
  await replace();
  const third = file(join(folders.jobs, "third.txt"), "third");
  assert.equal((await replace({ originalSha256: sha256("new"), replica: third, replicaSha256: sha256("third") })).done, true);
  for (const expected of ["new", "old"]) {
    assert.equal((await files.handlers.undo()).done, true);
    assert.equal(read(note), expected);
  }
  assert.deepEqual(await files.handlers.undo(), { done: false, message: "There is no replaced file to restore." });
  assert.equal(read(note), "old");
});

test("undo keeps a version that I changed after the replacement", async (t) => {
  const { folders, note, files, replace } = setUp(t);
  await replace();
  writeFileSync(note, "my own edit");
  const { done, message } = await files.handlers.undo();
  assert.equal(done, true);
  assert.equal(read(note), "old");
  assert.equal(read(join(folders.backups, /"(.+)"/.exec(message)![1]!)), "my own edit");
});

test("undo puts back a file that is missing", async (t) => {
  const { root, note, files, replace } = setUp(t);
  await replace();
  renameSync(note, join(root, "elsewhere", "moved.txt"));
  assert.equal((await files.handlers.undo()).done, true);
  assert.equal(read(note), "old");
});

test("replaces nothing when the original or the new version is not the approved one", async (t) => {
  const { root, docs, folders, file, note, replace } = setUp(t);
  const refused = async (change: Parameters<typeof replace>[0], reason: RegExp) => {
    const result = await replace(change);
    assert.equal(result.done, false);
    assert.equal(result.backup, null);
    assert.match(result.message, reason);
  };
  await refused({ originalSha256: sha256("other") }, /changed in the meantime/);
  await refused({ replicaSha256: sha256("other") }, /not the one that was approved/);
  await refused({ replica: file(join(root, "elsewhere", "x.txt"), "new") }, /not in the job folder/);
  await refused({ replica: join(folders.jobs, "..", "..", "elsewhere", "x.txt") }, /not in the job folder/);
  await refused({ replica: join(folders.jobs, "missing.txt") }, /not in the job folder/);
  symlinkSync(join(root, "elsewhere"), join(folders.jobs, "link"), "junction");
  await refused({ replica: join(folders.jobs, "link", "x.txt") }, /not in the job folder/);
  await refused({ original: join(docs, "missing.txt") }, /no longer there/);
  await refused({ original: docs }, /no longer there/);
  assert.equal(read(note), "old");
  assert.deepEqual(readdirSync(docs).sort(), ["note.txt", "private"]);
});

test("never writes to secured, outside or project folders, also not through a link", async (t) => {
  const { root, docs, folders, file, replica, files, replace } = setUp(t);
  const secret = file(join(docs, "private", "bank.txt"), "old");
  const outside = file(join(root, "elsewhere", "a.txt"), "old");
  const settings = file(join(folders.root, "config.json"), "old");
  symlinkSync(join(docs, "private"), join(docs, "shortcut"), "junction");
  for (const original of [secret, join(docs, "shortcut", "bank.txt"), outside, settings, `${secret}:stream`, `\\\\?\\${secret}`]) {
    const result = await replace({ original });
    assert.equal(result.done, false, original);
    assert.doesNotMatch(result.message, /bank|private/);
  }
  for (const target of ["private", "shortcut", ".ssh"].map((name) => join(docs, name, "new.txt")).concat(join(root, "elsewhere", "new.txt"), join(folders.root, "new.txt"))) {
    assert.equal((await files.handlers.saveNew({ source: replica, sha256: sha256("new"), target })).done, false, target);
    assert.equal(existsSync(target), false, target);
  }
  for (const path of [secret, outside, settings]) assert.equal(read(path), "old");
});

test("leaves read-only and locked files alone", async (t) => {
  const { docs, note, replace } = setUp(t);
  chmodSync(note, 0o444);
  assert.match((await replace()).message, /read-only/);
  chmodSync(note, 0o666);

  // Another program holds the file the way Word does: others may read it, nobody may replace it
  const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$f=[IO.File]::Open($env:HELD_FILE,'Open','ReadWrite','Read'); 'held'; [void][Console]::In.ReadLine(); $f.Close()"],
    { env: { ...process.env, HELD_FILE: note }, windowsHide: true });
  t.after(() => holder.kill());
  await once(holder.stdout, "data");
  const locked = await replace();
  assert.equal(locked.done, false);
  assert.match(locked.message, /open in another application/);
  assert.equal(read(note), "old");
  assert.deepEqual(readdirSync(docs).sort(), ["note.txt", "private"]);
  holder.stdin.end("\n");
  await once(holder, "close");
  assert.equal((await replace()).done, true, "works once the other program lets go");
});

test("sorts out a crash at each step after a restart", async (t) => {
  const { docs, note, start, replace, records } = setUp(t);
  await replace();
  const [record] = records();
  const temp = join(docs, `~wla-${record.id}.tmp`);
  const crash = (text: string, leftover: boolean) => {
    writeFileSync(note, text);
    if (leftover) writeFileSync(temp, "half a fi");
    writeFileSync(record.file, JSON.stringify({ ...record, file: undefined, state: "started" }));
  };

  crash("old", true); // while the new version was being written
  let files = start();
  await files.finishInterrupted();
  assert.equal(existsSync(temp), false);
  assert.equal(records()[0]!.state, "failed");
  assert.equal((await files.handlers.undo()).done, false);
  assert.equal(read(note), "old");

  crash("new", false); // after the swap, before the record was finished
  files = start();
  await files.finishInterrupted();
  assert.equal(records()[0]!.state, "done");
  assert.equal((await files.handlers.undo()).done, true);
  assert.equal(read(note), "old");
});

test("a process killed at any moment leaves the complete old or the complete new file", { timeout: 60_000 }, async (t) => {
  const { docs, folders, file, start } = setUp(t);
  const size = 10_000_000;
  const [before, after] = ["a".repeat(size), "b".repeat(size)];
  const original = file(join(docs, "big.txt"), before);
  const replica = file(join(folders.jobs, "big.txt"), after);
  const script = `
    import { fileHandlers } from ${JSON.stringify(new URL("../../packages/desktop/src/files.ts", import.meta.url).href)};
    import { configSchema } from "@wla/shared";
    const p = JSON.parse(process.env.CHANGE);
    const { handlers } = fileHandlers(configSchema.parse(p.config), p.folders);
    console.log("ready");
    console.log((await handlers.replace(p.change)).done);`;
  const change = { original, originalSha256: sha256(before), replica, replicaSha256: sha256(after) };
  const env = { ...process.env, CHANGE: JSON.stringify({ config: { allowedRoots: [docs], outputFolder: docs }, folders, change }) };
  const reached: string[] = [];
  for (const moment of [0, 10, 25, 50, "swapped"] as const) {
    writeFileSync(original, before);
    const child = spawn(process.execPath, ["--input-type=module-typescript", "-e", script], { env, cwd: join(import.meta.dirname, "..", ".."), stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (text) => (output += text));
    await once(child.stdout, "data");
    const closed = once(child, "close");
    const writing = () => readdirSync(docs).some((name) => name.endsWith(".tmp"));
    while (!writing()) await wait(1);
    if (moment === "swapped") while (writing()) await wait(1);
    else await wait(moment);
    child.kill();
    await closed;
    reached.push(output.includes("true") ? "finished" : writing() ? "before the swap" : "after the swap");
    assert.ok([change.originalSha256, change.replicaSha256].includes(sha256(readFileSync(original))), `killed at ${moment}`);
    await start().finishInterrupted();
    assert.deepEqual(readdirSync(docs).filter((name) => name.endsWith(".tmp")), []);
  }
  t.diagnostic(`killed: ${reached.join(", ")}`);
  assert.ok(reached.includes("before the swap"), "the kill must land during the work, or this test proves nothing");
});

test("saves a new file only where nothing exists yet and only if it cannot run code", async (t) => {
  const { docs, note, replica, files } = setUp(t);
  const save = (target: string, hash = sha256("new")) => files.handlers.saveNew({ source: replica, sha256: hash, target });
  const target = join(docs, "Agent Output", "June", "report.txt");
  assert.deepEqual(await save(target), { done: true, message: "Saved report.txt.", path: target });
  assert.equal(read(target), "new");
  assert.match((await save(note)).message, /already exists/);
  assert.equal(read(note), "old");
  for (const name of ["run.bat", "a.PS1", "a.exe.", "macro.docm", "nul.txt", "note.txt "]) assert.equal((await save(join(docs, name))).done, false, name);
  assert.match((await save(join(docs, "b.txt"), sha256("other"))).message, /not the one that was approved/);
  assert.equal(existsSync(join(docs, "b.txt")), false);

  const again = join(docs, "c.txt");
  writeFileSync(join(docs, `~wla-new-${sha256(again).slice(0, 16)}.tmp`), "ne"); // a crash during the copy
  assert.equal((await save(again)).done, true);
  assert.equal(read(again), "new");
  assert.deepEqual(readdirSync(docs, { recursive: true }).filter((name) => String(name).includes("~wla")), []);
});

test("deletes only its own backups, and only after the backup period", async (t) => {
  const { folders, file, files, replace } = setUp(t);
  const { backup } = await replace();
  const mine = file(join(folders.backups, "holiday.json"), "{}");
  files.deleteOldBackups(Date.now() + 29 * DAY_MS);
  assert.ok(existsSync(backup!));
  files.deleteOldBackups(Date.now() + 31 * DAY_MS);
  assert.deepEqual(readdirSync(folders.backups), [basename(mine)]);
});

test("the real process connects to control and obeys only the listed commands", { timeout: 20_000 }, async (t) => {
  const { docs, folders, note, replica } = setUp(t);
  mkdirSync(dirname(folders.config), { recursive: true });
  writeFileSync(folders.config, JSON.stringify({ allowedRoots: [docs], outputFolder: docs }));
  createKeys(folders.keys);
  const pipe = `wla-test-${randomBytes(8).toString("hex")}`;
  const connected = Promise.withResolvers<Connection>();
  const server = await listen({ keys: folders.keys, pipe: pipePath(pipe), handlers: () => ({}), onConnect: (_role, connection) => connected.resolve(connection) });
  t.after(() => server.close());
  const desktop = spawn(process.execPath, [join(import.meta.dirname, "../../packages/desktop/src/index.ts")],
    { env: { ...process.env, WLA_DATA: folders.root, WLA_PIPE: pipe }, stdio: "inherit" });
  t.after(() => desktop.kill());

  const control = await connected.promise;
  const change = { original: note, originalSha256: sha256("old"), replica, replicaSha256: sha256("new") };
  assert.equal((await control.call<{ done: boolean }>("replace", change)).done, true);
  assert.equal(read(note), "new");
  // Two at once must not both restore the same file
  const undone = await Promise.all([control.call<{ done: boolean }>("undo"), control.call<{ done: boolean }>("undo")]);
  assert.deepEqual(undone.map(({ done }) => done), [true, false]);
  assert.equal(read(note), "old");
  assert.ok((await control.call<{ memory: { totalGB: number } }>("status")).memory.totalGB > 0);
  assert.equal((await control.call<{ opened: boolean }>("open", { path: 5 })).opened, false);
  assert.equal((await control.call<{ done: boolean }>("replace", {})).done, false);
  for (const method of ["delete", "run", "finishInterrupted", "constructor"]) await assert.rejects(control.call(method, {}), /Unknown method/);
});
