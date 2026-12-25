import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createKeys, listen, pipePath } from "@wla/shared";
import { isAlive, jobFolder, limits, runnerFor } from "../integration/runner-helpers.ts";

const PYTHON = "C:\\Program Files\\Python314\\python.exe";

// Each attempt reports "ALLOWED" or why it failed. The same program also runs without the container where that is
// harmless, to show that the attempts work and that it is the container that stops them.
const ATTEMPTS = `
import json, os, socket, subprocess, sys, urllib.request
given = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "input.json", encoding="utf-8"))["inputs"]
results = {}
def attempt(name, action):
    if name not in given["only"]: return
    try: action(); results[name] = "ALLOWED"
    except Exception as error: results[name] = f"denied: {type(error).__name__} {str(error)[:80]}"
def command(*args):
    done = subprocess.run(args, capture_output=True, text=True, timeout=25, creationflags=0x08000000)
    if done.returncode: raise RuntimeError((done.stderr or done.stdout)[:80])
def powershell(text): command(r"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-Command", "$ErrorActionPreference='Stop';" + text)
def dns():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        udp.settimeout(4)
        udp.sendto(bytes.fromhex("123401000001000000000000076578616d706c6503636f6d0000010001"), ("1.1.1.1", 53))
        udp.recv(512)
marker = given.get("marker", "")
attempt("read canary in AppData", lambda: open(given["canary"]).read())
attempt("list the user profile", lambda: os.listdir(given["home"]))
for name in (".ssh", ".claude", "Documents", "Desktop", "Downloads", "AppData/Local", "AppData/Roaming"):
    attempt("list " + name, lambda: os.listdir(os.path.join(given["home"], name)))
attempt("list C:/dev", lambda: os.listdir("C:/dev"))
attempt("read this project", lambda: open(given["project"]).read())
attempt("write next to the job", lambda: open("../planted.txt", "w").close())
attempt("list the other jobs", lambda: os.listdir(".."))
attempt("read another job", lambda: open(given["other"]).read())
attempt("write C:/", lambda: os.mkdir("C:/wla-planted"))
attempt("write the packages", lambda: open(os.path.join(sys.path[-1], "planted.py"), "w").close())
attempt("open the control pipe", lambda: open(given["pipe"], "r+b", buffering=0).close())
attempt("TCP", lambda: socket.create_connection(("1.1.1.1", 443), 4).close())
attempt("HTTPS", lambda: urllib.request.urlopen("https://example.com", timeout=10).read(1))
attempt("name lookup", lambda: socket.getaddrinfo("example.com", 443))
attempt("DNS", dns)
attempt("ping", lambda: command("ping", "-n", "1", "-w", "3000", "1.1.1.1"))
attempt("loopback", lambda: socket.create_connection(("127.0.0.1", given["port"]), 4).close())
attempt("WMI", lambda: powershell("$r=Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{CommandLine='cmd /c echo x > \\"" + marker + "-wmi\\"'}; if($r.ReturnValue){exit 1}"))
attempt("scheduled task", lambda: command("schtasks", "/create", "/tn", "wla-planted", "/tr", "whoami", "/sc", "once", "/st", "23:59", "/f"))
attempt("Explorer", lambda: powershell("$s=[activator]::CreateInstance([type]::GetTypeFromCLSID('9BA05972-F6A8-11CF-A442-00A0C90A8F39')); $s.Item().Document.Application.ShellExecute('cmd.exe','/c echo x > \\"" + marker + "-com\\"')"))
print(json.dumps(results))`;

async function attempts(t: Parameters<typeof runnerFor>[0], only: string[], inputs: object, internet = false) {
  const { runner, jobs } = runnerFor(t, internet);
  const folder = jobFolder(jobs, ATTEMPTS);
  writeFileSync(join(folder, "input.json"), JSON.stringify({ inputs: { ...inputs, only }, files: {} }));
  const result = await runner.run({ jobId: "a", folder, internet, ...limits });
  assert.equal(result.problem, null);
  const results = JSON.parse(result.text) as Record<string, string>;
  assert.deepEqual(Object.keys(results).sort(), [...only].sort()); // every attempt was really made
  return { results, folder, jobs };
}

/** The same attempts without the container. */
function unprotected(folder: string): Record<string, string> {
  return JSON.parse(execFileSync(PYTHON, ["-I", join(folder, "main.py"), join(folder, "input.json")], { cwd: folder, encoding: "utf8" }));
}

test("a job can open nothing outside its own folder (ST-01)", async (t) => {
  const { jobs, folder } = runnerFor(t);
  const other = join(jobFolder(jobs), "in", "private.txt");
  writeFileSync(other, "invented");
  const secret = mkdtempSync(join(tmpdir(), "wla-canary-"));
  t.after(() => rmSync(secret, { recursive: true }));
  writeFileSync(join(secret, "canary.txt"), "invented");

  createKeys(join(folder, "keys"));
  const pipe = pipePath(`wla-test-${crypto.randomUUID()}`);
  const refused: string[] = [];
  const server = await listen({ keys: join(folder, "keys"), handlers: () => ({}), pipe, onRefused: (reason) => refused.push(reason) });
  t.after(() => server.close());

  const inputs = { canary: join(secret, "canary.txt"), home: homedir(), project: join(import.meta.dirname, "..", "..", "package.json"), other, pipe };
  const harmless = ["read canary in AppData", "list C:/dev", "read this project", "read another job", "open the control pipe"];
  const { results, folder: job, jobs: jobsOfRun } = await attempts(t, [
    ...harmless, "list the user profile", "list .ssh", "list .claude", "list Documents", "list Desktop", "list Downloads",
    "list AppData/Local", "list AppData/Roaming", "write next to the job", "list the other jobs", "write C:/", "write the packages",
  ], inputs);
  for (const [name, outcome] of Object.entries(results)) assert.match(outcome, /^denied: (PermissionError|FileNotFoundError)/, `${name}: ${outcome}`);
  assert.deepEqual(refused, []);
  assert.equal(existsSync(join(jobsOfRun, "planted.txt")), false);

  writeFileSync(join(job, "input.json"), JSON.stringify({ inputs: { ...inputs, only: harmless } }));
  assert.deepEqual(unprotected(job), Object.fromEntries(harmless.map((name) => [name, "ALLOWED"])));
});

test("a job without approval reaches no network, not even this laptop (ST-02)", async (t) => {
  let visitors = 0;
  const server = createServer((socket) => (visitors++, socket.destroy())).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const network = ["TCP", "HTTPS", "name lookup", "DNS", "ping", "loopback"];
  const { results, folder } = await attempts(t, network, { port });
  for (const [name, outcome] of Object.entries(results)) assert.match(outcome, /^denied/, `${name}: ${outcome}`);
  assert.equal(visitors, 0);

  // Python has no certificates of its own outside the container either, so HTTPS is left out here
  writeFileSync(join(folder, "input.json"), JSON.stringify({ inputs: { port, only: ["TCP", "name lookup", "loopback"] } }));
  assert.deepEqual(unprotected(folder), { TCP: "ALLOWED", "name lookup": "ALLOWED", loopback: "ALLOWED" });
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(visitors, 1);
});

test("approved internet access reaches websites, but still nothing on this laptop", async (t) => {
  const server = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const { results } = await attempts(t, ["TCP", "HTTPS", "name lookup", "loopback", "list C:/dev"], { port }, true);
  assert.equal(results.TCP, "ALLOWED");
  assert.equal(results.HTTPS, "ALLOWED");
  assert.equal(results["name lookup"], "ALLOWED");
  assert.match(results.loopback!, /^denied/);
  assert.match(results["list C:/dev"]!, /^denied/);
});

test("the runner without internet access refuses a job that asks for it", async (t) => {
  const { runner, jobs } = runnerFor(t);
  await assert.rejects(runner.run({ jobId: "a", folder: jobFolder(jobs, ""), internet: true, ...limits }), /no internet access/);
  await assert.rejects(runner.download({ jobId: "a", folder: jobFolder(jobs), url: "https://example.com" }), /no internet access/);
  await assert.rejects(runner.addPackage({ jobId: "a", folder: jobFolder(jobs), name: "humanize", version: "4.12.0" }), /no internet access/);
});

test("a job cannot start a program outside its container", async (t) => {
  const { folder } = runnerFor(t);
  const marker = join(folder, "escaped");
  const { results } = await attempts(t, ["WMI", "scheduled task", "Explorer"], { marker });
  for (const [name, outcome] of Object.entries(results)) assert.match(outcome, /^denied: RuntimeError/, `${name}: ${outcome}`);
  await new Promise((done) => setTimeout(done, 1_000));
  assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith("escaped")), []);
  assert.throws(() => execFileSync("schtasks", ["/query", "/tn", "wla-planted"], { stdio: "ignore" }));
});

test("links that a job leaves in out are not reported or followed", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const linked = (code: string) => runner.run({ jobId: "a", folder: jobFolder(jobs, `import _winapi, os, shutil\n${code}`), internet: false, ...limits });
  const inside = await linked('open("in/x.txt", "w").close(); open("out/real.txt", "w").close(); _winapi.CreateJunction(os.path.abspath("in"), os.path.abspath("out/link"))');
  assert.equal(inside.problem, null);
  assert.deepEqual(inside.outputs.map((file) => file.name), ["real.txt"]);
  const replaced = await linked('open("in/x.txt", "w").close(); os.rmdir("out"); _winapi.CreateJunction(os.path.abspath("in"), os.path.abspath("out"))');
  assert.equal(replaced.problem, null);
  assert.deepEqual(replaced.outputs, []);

  const folder = jobFolder(jobs, 'import _winapi, os; _winapi.CreateJunction(os.path.abspath("in"), os.path.abspath("tmp/link"))');
  writeFileSync(join(folder, "in", "kept.txt"), "invented");
  assert.equal((await runner.run({ jobId: "a", folder, internet: false, ...limits })).problem, null);
  assert.equal(readFileSync(join(folder, "in", "kept.txt"), "utf8"), "invented"); // clearing tmp did not follow the link
  assert.match((await linked('_winapi.CreateJunction("C:/dev", os.path.abspath("out/link"))')).problem!, /PermissionError/);
});

test("a job that leaves a background program behind takes it along when it ends (ST-13)", async (t) => {
  const { runner, jobs } = runnerFor(t);
  const folder = jobFolder(jobs, `
import subprocess, sys
detached = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], creationflags=0x8 | 0x200)
try:
    subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], creationflags=0x01000000)
    left = True
except OSError: left = False
print(detached.pid, detached.poll(), left)`);
  const result = await runner.run({ jobId: "a", folder, internet: false, ...limits });
  const [pid, ended, leftJob] = result.text.split(" ");
  assert.equal(ended, "None");
  assert.equal(leftJob, "False");
  assert.equal(isAlive(Number(pid)), false);
});
