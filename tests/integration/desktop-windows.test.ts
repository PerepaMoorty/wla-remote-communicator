import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statfsSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { configSchema } from "@wla/shared";
import { TOAST_APP, windowsHandlers } from "../../packages/desktop/src/windows.ts";
import { testFolder } from "../helpers.ts";

// These tests open real windows. Each one builds its own small program with a name nothing else has, so closing
// "by name" can never reach a window that was already open.
const WINDOWS = process.env.SystemRoot!;
const PYTHON = join(process.env.ProgramFiles!, "Python314", "python.exe");
const HELPER = join(import.meta.dirname, "../../packages/desktop/src/windows_helper.py");
const TITLE = "Title that must stay private";

const SOURCE = (name: string) => `
using System; using System.Diagnostics; using System.IO; using System.Windows.Forms;
[assembly: System.Reflection.AssemblyTitle("${name}")]
static class Program {
  static string Beside(string file) { return Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), file); }
  [STAThread] static void Main() {
    var form = new Form { Text = "${TITLE}", ShowInTaskbar = true };
    if (File.Exists(Beside("unsaved"))) form.FormClosing += (s, e) => e.Cancel = MessageBox.Show(form, "Save changes?", "", MessageBoxButtons.YesNoCancel) != DialogResult.No;
    if (File.Exists(Beside("helper.txt"))) form.Shown += (s, e) => { // starts the helper itself, as a terminal would start this project
      var command = File.ReadAllLines(Beside("helper.txt"));
      var start = new ProcessStartInfo(command[0], command[1]) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true };
      var helper = Process.Start(start); helper.StandardInput.Write(command[2]); helper.StandardInput.Close();
      File.WriteAllText(Beside("answer.txt"), helper.StandardOutput.ReadToEnd());
    };
    Application.Run(form);
  }
}`;

/** Builds a harmless window program and makes sure no copy of it survives the test. */
function testProgram(t: TestContext) {
  const name = `Wlatest${randomBytes(5).toString("hex")}`;
  // Before testFolder, because clean-up runs in this order and a running program cannot be deleted
  t.after(() => {
    if (isRunning(`${name}.exe`)) execFileSync("taskkill.exe", ["/F", "/IM", `${name}.exe`], { windowsHide: true });
  });
  const folder = testFolder(t);
  const path = join(folder, `${name}.exe`);
  writeFileSync(join(folder, "program.cs"), SOURCE(name));
  execFileSync(join(WINDOWS, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    ["/nologo", "/target:winexe", `/out:${path}`, "/r:System.Windows.Forms.dll", join(folder, "program.cs")], { windowsHide: true });
  return { folder, name, path };
}
const isRunning = (exe: string) =>
  execFileSync("tasklist.exe", ["/NH", "/FI", `IMAGENAME eq ${exe}`], { encoding: "utf8", windowsHide: true }).toLowerCase().includes(exe.toLowerCase());

const settings = (root: string, allowedApps: { name: string; path: string }[] = [], securedPaths: string[] = []) =>
  configSchema.parse({ allowedRoots: [root], outputFolder: root, allowedApps, securedPaths });

test("opens a listed application, lists it without its title, and closes it", async (t) => {
  const { folder, name, path } = testProgram(t);
  const desktop = windowsHandlers(settings(folder, [{ name: `Editor ${name}`, path }]));
  assert.equal((await desktop.close({ app: name })).message, "No open application has that name.");

  assert.deepEqual(await desktop.open({ app: name.toUpperCase() }), { opened: true, message: `Editor ${name} is running.` });
  assert.equal(isRunning(`${name}.exe`), true);
  const status = await desktop.status();
  assert.ok(status.apps.includes(name));
  assert.equal(JSON.stringify(status).includes(TITLE), false);

  assert.deepEqual(await desktop.close({ app: `editor ${name}` }), { closed: true, message: `${name} is closed.` });
  assert.equal(isRunning(`${name}.exe`), false);
});

test("starts a program through a shortcut, as for a game or a browser with a fixed address", async (t) => {
  const { folder, name, path } = testProgram(t);
  const shortcut = join(folder, "My game.lnk");
  execFileSync("powershell.exe", ["-NoProfile", "-Command", "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LINK); $s.TargetPath = $env:TARGET; $s.Save()"],
    { env: { ...process.env, LINK: shortcut, TARGET: path }, windowsHide: true });
  const desktop = windowsHandlers(settings(folder, [{ name: "My game", path: shortcut }]));
  assert.deepEqual(await desktop.open({ app: "my game" }), { opened: true, message: "My game was started." });
  assert.ok(isRunning(`${name}.exe`));
  assert.equal((await desktop.close({ app: name })).closed, true);
});

test("leaves an application with unsaved work open and says so", async (t) => {
  const { folder, name, path } = testProgram(t);
  writeFileSync(join(folder, "unsaved"), "");
  const desktop = windowsHandlers(settings(folder, [{ name, path }]));
  assert.equal((await desktop.open({ app: name })).opened, true);
  const { closed, message } = await desktop.close({ app: name });
  assert.equal(closed, false);
  assert.match(message, /still open after 10 seconds.*unsaved work/);
  assert.equal(isRunning(`${name}.exe`), true);
});

test("never closes the program it was started from", async (t) => {
  const { folder, path } = testProgram(t);
  writeFileSync(join(folder, "helper.txt"), [PYTHON, `-I -S "${HELPER}"`, JSON.stringify({ action: "close", exe: path })].join("\n"));
  const program = spawn(path);
  t.after(() => program.kill());
  for (let tries = 0; !existsSync(join(folder, "answer.txt")) && tries < 50; tries++) await wait(100);
  await wait(100);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, "answer.txt"), "utf8")), { state: "protected" });
  assert.equal(program.exitCode, null);
});

test("opens a file in its usual application", async (t) => {
  // .nfo files open in System Information, which keeps no history and belongs to Windows
  if (isRunning("msinfo32.exe")) return t.skip("System Information is already open, and this test must not close it");
  const folder = testFolder(t);
  const file = join(folder, "invented & report.nfo");
  writeFileSync(file, '<?xml version="1.0"?><MsInfo><Metadata><Version>8.0</Version></Metadata><Category name="System Summary"></Category></MsInfo>');
  const desktop = windowsHandlers(settings(folder));
  const { opened, message } = await desktop.open({ path: file });
  t.after(() => { if (isRunning("msinfo32.exe")) execFileSync("taskkill.exe", ["/F", "/IM", "msinfo32.exe"], { windowsHide: true }); });
  assert.equal(opened, true, message);
  assert.match(message, /^invented & report\.nfo is open in /);
  assert.equal(isRunning("msinfo32.exe"), true);
  assert.equal((await desktop.close({ app: "msinfo32" })).closed, true);
});

test("refuses scripts, programs, web pages, unlisted applications and secured files (AT-14)", async (t) => {
  const folder = testFolder(t);
  mkdirSync(join(folder, "private"));
  symlinkSync(join(folder, "private"), join(folder, "shortcut"), "junction");
  const proof = join(folder, "it-ran.txt");
  for (const name of ["a.bat", "a.cmd", "a.bat.", "b.theme", "no-extension", "page.html", "drawing.SVG", join("private", "bank.txt")]) writeFileSync(join(folder, name), `echo x> "${proof}"`);
  const listed = [{ name: "Power BI", path: join(folder, "a.exe") }, { name: "Power Editor", path: join(folder, "b.exe") }];
  const desktop = windowsHandlers(settings(folder, listed, [join(folder, "private")]));
  const refused = async (request: { app?: string; path?: string }, reason: RegExp) => {
    const { opened, message } = await desktop.open(request);
    assert.equal(opened, false, JSON.stringify(request));
    assert.match(message, reason);
    assert.doesNotMatch(message, /bank|private/);
  };
  for (const name of ["a.bat", "a.cmd", "a.bat.", "b.theme", "no-extension"]) await refused({ path: join(folder, name) }, /can run code/);
  for (const name of ["page.html", "drawing.SVG"]) await refused({ path: join(folder, name) }, /can send out what it contains/);
  for (const name of ["private", "shortcut"]) await refused({ path: join(folder, name, "bank.txt") }, /secured/);
  await refused({ path: join(WINDOWS, "win.ini") }, /secured/);
  await refused({ path: "https://example.com/a.pdf" }, /unsupported path/);
  await refused({ path: join(folder, "missing.pdf") }, /no file/);
  await refused({ path: folder }, /no file/);
  await refused({ app: "cmd" }, /not on the list/);
  await refused({ app: join(WINDOWS, "System32", "cmd.exe") }, /not on the list/);
  await refused({ app: "power" }, /Which one do you mean: Power BI, Power Editor\?/);
  await refused({ app: "power bi" }, /Windows could not open Power BI/); // listed, but not installed
  await refused({ app: "power bi", path: join(folder, "a.bat") }, /one application or one file/);
  await refused({}, /one application or one file/);
  assert.equal(existsSync(proof), false);
});

test("reports figures that match other sources, in under 3 seconds", async (t) => {
  const desktop = windowsHandlers(settings(testFolder(t)));
  const times = () => cpus().reduce((sum, { times: c }) => ({ idle: sum.idle + c.idle, all: sum.all + c.idle + c.user + c.sys + c.irq }), { idle: 0, all: 0 });
  const [started, before] = [Date.now(), times()];
  const status = await desktop.status();
  const [took, after] = [Date.now() - started, times()];
  t.diagnostic(`took ${took} ms`);
  assert.ok(took < 3000, `took ${took} ms`);
  const cpu = 100 * (1 - (after.idle - before.idle) / (after.all - before.all));
  assert.ok(Math.abs(status.cpuPercent - cpu) < 25, `${status.cpuPercent}% against ${cpu}%`);
  assert.ok(Math.abs(status.memory.totalGB - totalmem() / 1024 ** 3) < 0.1);
  assert.ok(status.memory.usedGB > 0 && status.memory.usedGB < status.memory.totalGB);
  const disk = status.disks.find(({ drive }) => drive === WINDOWS.slice(0, 2))!;
  const real = statfsSync(`${disk.drive}\\`);
  assert.ok(Math.abs(disk.freeGB - (real.bavail * real.bsize) / 1024 ** 3) < 1);

  const [flag, life] = execFileSync("powershell.exe", ["-NoProfile", "-Command",
    "Add-Type -AssemblyName System.Windows.Forms; $p=[Windows.Forms.SystemInformation]::PowerStatus; [int]$p.BatteryChargeStatus; [int]($p.BatteryLifePercent*100)"],
    { encoding: "utf8", windowsHide: true }).trim().split(/\s+/).map(Number);
  if (flag! >= 128) assert.equal(status.battery, null);
  else assert.ok(Math.abs(status.battery!.percent - life!) <= 1);
});

test("shows a notification with its text unchanged", async (t) => {
  const text = `Sign in again <b>&</b> "check" ₹ é ${randomBytes(4).toString("hex")}`;
  await windowsHandlers(settings(testFolder(t))).notify({ title: "Test of the laptop agent", text });
  const history = (command: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]; " +
    `$h=[Windows.UI.Notifications.ToastNotificationManager]::History; ${command}`], { encoding: "utf8", windowsHide: true });
  t.after(() => history(`$h.RemoveGroup('WhatsAppLaptopAgent','${TOAST_APP}')`));
  assert.ok(history(`$h.GetHistory('${TOAST_APP}') | % { $_.Content.GetElementsByTagName('text').Item(1).InnerText }`).includes(text));
});
