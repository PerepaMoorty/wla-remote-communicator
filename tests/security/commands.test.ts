import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { commandHandlers } from "../../packages/desktop/src/commands.ts";
import { testFolder } from "../helpers.ts";

// The real helper with real scripts that misbehave. `grace` keeps my own mouse from ending a test.
const PYTHON = join(process.env.ProgramFiles!, "Python314", "python.exe");
const FOREVER = "import time\nprint('keep awake')\ntime.sleep(9999)";

function setUp(t: TestContext, grace = 9999, endMs?: number, startMs?: number) {
  const root = testFolder(t);
  const ends: { name: string; reason: string; detail: string | null }[] = [];
  const closed: string[] = [];
  const { handlers, restore } = commandHandlers({
    folders: { backups: root }, grace, endMs, startMs, onEnded: (end) => void ends.push(end),
    close: async ({ app }) => (closed.push(app), { closed: true, message: "" }),
  });
  t.after(() => handlers.endCommand());
  const once = async (code: string) => (await handlers.startCommand({ name: "test", code, lasting: false })).message;
  const lasting = (code: string) => handlers.startCommand({ name: "test", code, lasting: true });
  /** Processes whose command line holds this text. */
  const running = (text: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command",
    `@(Get-CimInstance Win32_Process -Filter "Name='python.exe'" | Where-Object { $_.CommandLine -like '*${text}*' }).ProcessId`], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean).map(Number);
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await wait(100); assert.ok(done()); };
  return { root, ends, closed, handlers, restore, once, lasting, running, until };
}

test("a script cannot read my profile, write or delete anything, change the registry, or reach other programs", async (t) => {
  const h = setUp(t);
  const mine = join(tmpdir(), `wla-test-${process.pid}.txt`); // in my profile; the project folder may be read by every account
  writeFileSync(mine, "private");
  t.after(() => rmSync(mine, { force: true }));
  const shared = join(h.root, "shared.txt");
  writeFileSync(shared, "x");
  const other = spawn(PYTHON, ["-c", "import time; time.sleep(60)"]);
  t.after(() => other.kill());
  const pipe = `wla-test-${process.pid}`;
  const server = createServer().listen({ path: `\\\\.\\pipe\\${pipe}`, readableAll: true, writableAll: true });
  t.after(() => server.close());
  const attempts = {
    read: `open(${JSON.stringify(mine)}).read()`,
    list: `os.listdir(${JSON.stringify(homedir())})`,
    change: `open(${JSON.stringify(mine)}, "w")`,
    delete: `os.remove(${JSON.stringify(mine)})`,
    "delete a shared file": `os.remove(${JSON.stringify(shared)})`,
    "new file": `open(${JSON.stringify(join(h.root, "new.txt"))}, "x")`,
    "shared folder": `open(r"C:\\Users\\Public\\wla-test.txt", "x")`,
    "program data": `open(r"C:\\ProgramData\\wla-test.txt", "x")`,
    registry: `winreg.CreateKey(winreg.HKEY_CURRENT_USER, r"Software\\WlaTest")`,
    "start a program": `subprocess.run(["cmd", "/c", "exit"])`,
    "end a program": `os.kill(${other.pid}, 9)`,
    "read the project": `open(${JSON.stringify(import.meta.filename)}).read()`,
    website: `socket.create_connection(("1.1.1.1", 443), 3)`,
    "look up a name": `socket.getaddrinfo("example.com", 443)`,
    "this laptop": `socket.create_connection(("127.0.0.1", 135), 2)`,
    "network folder": `os.listdir(r"\\\\localhost\\C$")`,
    "the agent's pipe": `open(r"\\\\.\\pipe\\${pipe}", "r+b", buffering=0)`,
  };
  const code = `import os, socket, subprocess, winreg, sys\nworked = []\n${Object.entries(attempts).map(([name, line]) => `try:\n  ${line}\n  worked.append("${name}")\nexcept OSError: pass`).join("\n")}\nsys.exit("worked: " + ", ".join(worked))`;
  assert.equal(await h.once(code), "test did not run: worked:.");
  assert.equal(readFileSync(mine, "utf8"), "private");
  assert.equal(other.exitCode, null);
});

test("a script gets no connection of its helper, so it cannot speak to desktop in the helper's name", async (t) => {
  const h = setUp(t);
  const code = `import ctypes as c, sys
k = c.WinDLL("kernel32"); k.GetFileType.argtypes = [c.c_void_p]; k.GetStdHandle.restype = c.c_void_p
found = 0
for handle in range(4, 4000, 4):
    if handle in [k.GetStdHandle(n) for n in (-10, -11, -12)]: continue
    try: found += k.GetFileType(handle) == 3
    except OSError: pass
sys.exit(f"pipes {found}")`;
  assert.equal(await h.once(code), "test did not run: pipes 0.");
});

test("a helper that hangs does not hold up everything else", async (t) => {
  const h = setUp(t, 9999, undefined, 0); // no time to start
  assert.equal((await h.lasting(FOREVER)).message, "test did not run: it was ended from outside.");
  assert.deepEqual(await h.handlers.runningCommand(), { name: null });
  // A call to Windows that never returns, and one that is only slow
  const watched = (steps: string) => execFileSync(PYTHON, ["-B", "-c", `import sys, time; sys.path.insert(0, ${JSON.stringify(join(import.meta.dirname, "../../packages/desktop/src"))}); import command_helper as h; h.HANGS_SECONDS = 2; dog = h.Watchdog()\n${steps}`], { encoding: "utf8" });
  assert.throws(() => watched("time.sleep(20)"), { status: 1 });
  assert.match(watched("for _ in range(5): dog.turns += 1; time.sleep(1)\nprint('alive')"), /alive/);
});

test("a lasting command whose script is done at once is not reported as on", async (t) => {
  const h = setUp(t);
  assert.deepEqual(await h.lasting("pass"), { started: true, on: false, message: "test is done." });
  assert.deepEqual(h.ends, []);
});

test("a script cannot type, or see other windows", async (t) => {
  const h = setUp(t);
  const code = `import ctypes, sys, time
from ctypes import wintypes as w
u = ctypes.windll.user32
found = []
kind = ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
u.EnumWindows(kind(lambda h, _: found.append(h) or True), 0)
class Last(ctypes.Structure): _fields_ = [("size", w.UINT), ("time", w.DWORD)]
class Input(ctypes.Structure): _fields_ = [("type", w.DWORD), ("mouse", ctypes.c_long * 8)]
before, after = Last(8, 0), Last(8, 0)
arrived = 0
for _ in range(3):  # my own mouse can move at the same moment, but not three times
    u.GetLastInputInfo(ctypes.byref(before))
    move = Input(0); move.mouse[3] = 1
    u.SendInput(1, ctypes.byref(move), 40)
    u.GetLastInputInfo(ctypes.byref(after))
    arrived += after.time != before.time
    time.sleep(0.05)
sys.exit(f"windows {len(found)}, typed {arrived == 3}")`;
  assert.equal(await h.once(code), "test did not run: windows 0, typed False.");
});

test("an unknown request, too many requests, too much memory or an error ends the script", async (t) => {
  const h = setUp(t);
  const results = await Promise.all([
    h.once("print('format c:')"), h.once("while True: print('lock it')"), h.once("x = bytearray(10**9)"), h.once("while True: print('x', end='')"),
    h.once("1 / 0"), h.once("for i in range(50): print('close nothing', flush=True)\nimport time; time.sleep(9)"),
  ]);
  for (const [i, expected] of [/does not exist: "format c:"/, /does not exist/, /MemoryError/, /does not exist/, /division by zero/, /too much at once/].entries()) assert.match(results[i]!, expected);
});

test("a script that never ends uses little processor time and stops at once on off", async (t) => {
  const h = setUp(t);
  assert.deepEqual(await h.lasting("while True: pass"), { started: true, on: true, message: "test is on." });
  assert.deepEqual(await h.handlers.runningCommand(), { name: "test" });
  assert.match((await h.lasting(FOREVER)).message, /still on/);
  const began = Date.now();
  assert.deepEqual(await h.handlers.endCommand(), { ended: "test" });
  assert.ok(Date.now() - began < 2_000);
  assert.deepEqual(h.ends, [{ name: "test", reason: "off", detail: null }]);
  assert.deepEqual(await h.handlers.endCommand(), { ended: null });
  assert.deepEqual(h.running("while True: pass"), []);
});

test("using the laptop ends a lasting command", async (t) => {
  const h = setUp(t, 1.5);
  await h.lasting(FOREVER);
  await wait(1_000);
  // A mouse move over no distance
  execFileSync(PYTHON, ["-c", "import ctypes\nclass I(ctypes.Structure): _fields_=[('t',ctypes.c_ulong),('m',ctypes.c_long*8)]\ni=I(0); i.m[3]=1\nctypes.windll.user32.SendInput(1,ctypes.byref(i),40)"]);
  await h.until(() => h.ends.length === 1);
  assert.equal(h.ends[0]!.reason, "used");
});

test("if the helper is killed, Windows ends the script, and I am told", async (t) => {
  const h = setUp(t);
  const mark = `mark_${Date.now()}`;
  await h.lasting(`${mark} = 1\n${FOREVER}`);
  const [script] = h.running(mark);
  assert.ok(script);
  const parent = Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${script}").ParentProcessId`], { encoding: "utf8" }));
  process.kill(parent);
  await h.until(() => h.ends.length === 1);
  assert.deepEqual(h.ends[0], { name: "test", reason: "failed", detail: "it was ended from outside" });
  assert.deepEqual(h.running(mark), []);
});

test("off also works when the helper no longer answers", async (t) => {
  const h = setUp(t, 9999, 0); // no time to answer
  const mark = `mark_${Date.now()}`;
  await h.lasting(`${mark} = 1\n${FOREVER}`);
  assert.deepEqual(await h.handlers.endCommand(), { ended: "test" });
  assert.equal(h.ends[0]!.detail, "it was ended from outside");
  assert.deepEqual(h.running(mark), []);
});

test("if desktop dies, the script ends too", async (t) => {
  const h = setUp(t);
  const mark = `mark_${Date.now()}`;
  const url = new URL("../../packages/desktop/src/commands.ts", import.meta.url).href;
  const desktop = spawn(process.execPath, ["--input-type=module", "-e", `
    const { commandHandlers } = await import(${JSON.stringify(url)});
    const { handlers } = commandHandlers({ folders: { backups: ${JSON.stringify(h.root)} }, grace: 9999, onEnded() {}, close() {} });
    await handlers.startCommand({ name: "x", lasting: true, code: ${JSON.stringify(`${mark} = 1\n${FOREVER}`)} });
    console.log("on");`]);
  t.after(() => desktop.kill());
  await new Promise((done) => desktop.stdout.once("data", done));
  assert.equal(h.running(mark).length, 1);
  desktop.kill("SIGKILL");
  await wait(1_500);
  assert.deepEqual(h.running(mark), []);
});

test("the volume goes back after off, and after a crash when desktop starts again", async (t) => {
  const h = setUp(t);
  const helper = join(import.meta.dirname, "../../packages/desktop/src");
  const volume = () => Number(execFileSync(PYTHON, ["-B", "-c", `import sys; sys.path.insert(0, ${JSON.stringify(helper)}); import command_helper as h; print(h.get_volume())`], { encoding: "utf8" }));
  let before: number;
  try {
    before = volume();
  } catch {
    return t.skip("this computer has no sound");
  }
  const record = join(h.root, "command-volume.json");
  const near = Math.round(before * 100); // so that nobody hears the test
  await h.lasting(`print('volume ${near}')\n${FOREVER}`);
  assert.ok(existsSync(record));
  await h.handlers.endCommand();
  assert.ok(Math.abs(volume() - before) < 0.001);
  assert.equal(existsSync(record), false);
  writeFileSync(record, JSON.stringify({ volume: before })); // what a crash leaves behind
  await h.restore();
  assert.equal(existsSync(record), false);
  writeFileSync(record, "{damaged");
  await h.restore();
  assert.equal(existsSync(record), false);
});

test("a script is checked without running it, and may ask to close an application", async (t) => {
  const h = setUp(t);
  mkdirSync(join(h.root, "x"));
  assert.deepEqual(await h.handlers.checkCommand({ code: "print('lock')" }), { problem: null });
  assert.match((await h.handlers.checkCommand({ code: "print(" })).problem!, /never closed/);
  assert.equal(await h.once("print('close Notepad')"), "test is done.");
  assert.deepEqual(h.closed, ["Notepad"]);
});
