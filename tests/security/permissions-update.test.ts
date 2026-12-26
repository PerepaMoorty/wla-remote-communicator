// Runs the real permission scripts on invented folders, and checks that looking only at changes finds the same as looking at everything.
// Signing in is replaced: a "stand-in" is my own sign-in, limited so that Windows treats it as the invented account.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { testFolder } from "../helpers.ts";

const PROJECT = join(import.meta.dirname, "..", "..");
const AGENT = "S-1-5-21-1-2-3-9001";
const OTHER = "S-1-5-21-1-2-3-9002";
const administrator = spawnSync("net.exe", ["session"]).status === 0;

describe("permissions for what changed", { skip: administrator ? false : "NOT TESTED: run this in an administrator window" }, () => {
  const cleanUp: (() => void)[] = [];
  let base: string, data: string, documents: string, bank: string, pictures: string, scripts: string;

  const file = (path: string) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, "invented"), path);
  const powershell = (code: string) => {
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `$ErrorActionPreference = 'Stop'; ${code}`], { encoding: "utf8", windowsHide: true });
    return { status: run.status, text: run.stdout + run.stderr };
  };
  const icacls = (...args: string[]) => {
    const run = spawnSync("icacls.exe", args, { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  };
  const read = (...path: string[]) => JSON.parse(readFileSync(join(data, ...path), "utf8").replace(/^\uFEFF/, ""));
  const options = () => `-Data '${data}' -OwnerProfile '${join(base, "me")}' -Closed '${join(base, "open")}'`;
  const update = () => {
    const run = powershell(`& '${scripts}\\update-permissions.ps1' ${options()} -ProgramFolder '${join(base, "program")}'; exit $LASTEXITCODE`);
    return { ...run, onlyChanges: /Items to look at/.test(run.text) && !/not enough/.test(run.text), result: existsSync(join(data, "control", "permissions-ok.json")) ? read("control", "permissions-ok.json") : null };
  };
  /** Which of these files each stand-in can open, found by really opening them. */
  const open = (...paths: string[]) => {
    const run = powershell(`Import-Module '${scripts}\\common.psm1'; foreach ($path in ${paths.map((path) => `'${path}'`).join(",")}) { @(foreach ($sid in '${AGENT}', '${OTHER}') { [Wla.Native]::RightsAs([Wla.Native]::SignIn($sid, $null), $path) -band 3 }) -join ' ' }`);
    assert.equal(run.status, 0, run.text);
    return run.text.trim().split(/\r?\n/);
  };
  const CLOSED = "0 0";
  const READABLE = "1 0"; // by the agent only
  const OPEN = "3 3";

  before(() => {
    base = testFolder({ after: (fn: () => void) => cleanUp.push(fn) } as any);
    data = join(base, "data");
    documents = join(base, "me", "Documents");
    bank = join(documents, "Bank");
    pictures = join(base, "me", "Pictures");
    // The scripts, with only the sign-in replaced
    scripts = join(base, "code", "scripts");
    cpSync(join(PROJECT, "scripts"), scripts, { recursive: true });
    symlinkSync(join(PROJECT, "node_modules"), join(base, "code", "node_modules"), "junction");
    const source = readFileSync(join(scripts, "windows.cs"), "utf8");
    const start = source.indexOf("        public static IntPtr SignIn(");
    const end = source.indexOf("        public static void SignOut(");
    assert.ok(start > 0 && end > start);
    writeFileSync(join(scripts, "windows.cs"), `${source.slice(0, start)}
        [StructLayout(LayoutKind.Sequential)] struct Sid { public IntPtr Value; public int Attributes; }
        [DllImport("advapi32", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr token, int flags, int a, IntPtr b, int c, IntPtr d, int count, Sid[] limit, out IntPtr result);
        // Windows then allows only what the invented account, or everybody, may do
        public static IntPtr SignIn(string account, System.Security.SecureString password)
        {
            var sids = new[] { account, "S-1-1-0", "S-1-5-11", "S-1-5-32-545" }.Select(text => { var sid = new SecurityIdentifier(text); var bytes = new byte[sid.BinaryLength]; sid.GetBinaryForm(bytes, 0);
                var memory = Marshal.AllocHGlobal(bytes.Length); Marshal.Copy(bytes, 0, memory, bytes.Length); return new Sid { Value = memory }; }).ToArray();
            IntPtr token;
            if (!CreateRestrictedToken(WindowsIdentity.GetCurrent().Token, 1, 0, IntPtr.Zero, 0, IntPtr.Zero, sids.Length, sids, out token)) throw new Win32Exception();
            return token;
        }
${source.slice(end)}`);

    for (const name of ["report.txt", "Bank\\statement.txt", "moving.txt", "project\\plan.txt", "project\\deep\\notes.txt"]) file(join(documents, name));
    for (let n = 0; n < 300; n++) file(join(documents, "many", `${n}.txt`));
    file(join(pictures, "photo.txt"));
    file(join(base, "open", "code.txt"));
    file(join(base, "program", "hook.txt"));
    // Everybody may do everything here, so only the entries that the scripts add can close it
    // Not in "me" itself: being allowed to delete what is in a folder is enough to delete Documents
    icacls(join(base, "me"), "/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-1-0:RX");
    for (const folder of [documents, pictures, join(base, "open")]) icacls(folder, "/grant", "*S-1-1-0:(OI)(CI)F");
    icacls(join(base, "program"), "/inheritance:r", "/grant:r", "*S-1-5-32-544:(OI)(CI)F", "*S-1-5-32-545:(OI)(CI)RX");
    mkdirSync(join(data, "config"), { recursive: true });
    configure({});
    const run = powershell(`Import-Module '${scripts}\\common.psm1'; $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
      $password = New-Object Security.SecureString; $password.AppendChar('x')
      # The name is what the replaced SignIn gets, so it is the number here. "wla-agent" is the name that may read
      $names = 'wla-agent', 'wla-run', 'wla-bridge', 'wla-control', 'wla-run-net'
      $all = @{ owner = $me; accounts = @(foreach ($n in 0..4) { @{ Name = $names[$n]; Sid = "S-1-5-21-1-2-3-900$($n + 1)"; Password = $password } }) }
      foreach ($entry in $grants.GetEnumerator()) { $path = Join-Path '${data}' $entry.Name; if (-not (Test-Path $path)) { if ([IO.Path]::GetExtension($path)) { New-Item -ItemType File -Force $path } else { New-Item -ItemType Directory -Force $path } }; Set-Access $path $entry.Value $all }
      Set-Access '${data}' @{} $all
      Save-State '${data}' $me $all.accounts`);
    assert.equal(run.status, 0, run.text);
    // Only the check signs in by name; let it use the number of the account
    const check = readFileSync(join(scripts, "check-permissions.ps1"), "utf8");
    assert.ok(check.includes("SignIn($account.name,"));
    writeFileSync(join(scripts, "check-permissions.ps1"), check.replace("SignIn($account.name,", "SignIn($account.sid,"));
  });
  after(() => {
    // Not on `base`: icacls would follow the link to node_modules
    if (base) for (const name of ["me", "open", "data", "program"]) spawnSync("icacls.exe", [join(base, name), "/reset", "/T", "/C", "/Q"]);
    cleanUp.forEach((fn) => fn());
  });
  const configure = (more: object) =>
    writeFileSync(join(data, "config", "config.json"), JSON.stringify({ allowedRoots: [documents], outputFolder: join(documents, "Agent Output"), securedPaths: [bank], securedPatterns: ["*passport*"], ...more }));

  test("the first run handles everything, the next one only what changed", () => {
    assert.deepEqual(open(join(bank, "statement.txt"), join(documents, "report.txt")), [OPEN, OPEN]);
    const first = update();
    assert.equal(first.status, 0, first.text);
    assert.equal(first.onlyChanges, false);
    assert.equal(first.result.ok, true);
    assert.ok(first.result.tries > 1_200, first.text);
    assert.deepEqual(open(join(bank, "statement.txt"), join(documents, "report.txt"), join(base, "open", "code.txt")), [CLOSED, READABLE, CLOSED]);

    const second = update();
    assert.equal(second.status, 0, second.text);
    assert.equal(second.onlyChanges, true, second.text);
    assert.ok(second.result.tries < first.result.tries / 2, second.text);
    assert.ok(second.result.checkedAt > first.result.checkedAt);
  });

  test("a file or folder that was moved, added or opened by hand is closed by a run for the changes", () => {
    renameSync(join(documents, "moving.txt"), join(bank, "moving.txt"));
    renameSync(join(documents, "project"), join(bank, "project"));
    renameSync(join(documents, "many", "7.txt"), join(documents, "many", "my passport.txt"));
    file(join(bank, "new.txt"));
    icacls(join(bank, "statement.txt"), "/grant", "*S-1-1-0:F");
    const secured = ["moving.txt", "project\\plan.txt", "project\\deep\\notes.txt", "new.txt", "statement.txt"].map((name) => join(bank, name)).concat(join(documents, "many", "my passport.txt"));
    assert.deepEqual(open(...secured), [READABLE, READABLE, READABLE, CLOSED, OPEN, READABLE]);
    const run = update();
    assert.equal(run.status, 0, run.text);
    assert.equal(run.onlyChanges, true, run.text);
    assert.deepEqual(open(...secured), secured.map(() => CLOSED));
  });

  test("the check of the changes itself finds an open file, and then everything is handled again", () => {
    icacls(join(bank, "new.txt"), "/grant", "*S-1-1-0:F");
    const run = powershell(`Import-Module '${scripts}\\common.psm1'; $proof = Get-Content '${join(data, "setup", "proof.json")}' -Raw | ConvertFrom-Json; $changes = New-Object Wla.Changes
      foreach ($drive in $proof.positions.PSObject.Properties) { if (-not $changes.Read($drive.Name, $drive.Value)) { throw 'too old' } }
      & '${scripts}\\check-permissions.ps1' ${options()} -ProgramFolder '${join(base, "program")}' -Changes $changes -Print $proof.print; exit $LASTEXITCODE`);
    assert.equal(run.status, 1, run.text);
    assert.equal(read("control", "permissions-ok.json").ok, false);
    const next = update();
    assert.equal(next.status, 0, next.text);
    assert.equal(next.onlyChanges, false);
    assert.deepEqual(open(join(bank, "new.txt")), [CLOSED]);
  });

  test("another configuration, or a journal that does not reach back, means everything", () => {
    configure({ allowedRoots: [pictures], outputFolder: join(pictures, "Agent Output") });
    const other = update();
    assert.equal(other.status, 0, other.text);
    assert.equal(other.onlyChanges, false, other.text);
    assert.deepEqual(open(join(pictures, "photo.txt"), join(bank, "statement.txt")), [READABLE, CLOSED]);
    assert.deepEqual(open(join(documents, "report.txt")), [OPEN], "it is no longer ours to close");

    const proof = read("setup", "proof.json");
    for (const drive of Object.keys(proof.positions)) proof.positions[drive] = `${proof.positions[drive].split(":")[0]}:1`;
    writeFileSync(join(data, "setup", "proof.json"), JSON.stringify(proof));
    const old = update();
    assert.equal(old.status, 0, old.text);
    assert.equal(old.onlyChanges, false);
    assert.equal(update().onlyChanges, true);
  });

  test("once a day everything is handled after the changes", () => {
    const proof = read("setup", "proof.json");
    proof.fullAt = new Date(Date.now() - 21 * 3_600_000).toISOString();
    writeFileSync(join(data, "setup", "proof.json"), JSON.stringify(proof));
    const run = update();
    assert.equal(run.status, 0, run.text);
    assert.equal(run.text.match(/^Passed\./gm)?.length, 2, run.text);
    assert.ok(Date.now() - Date.parse(read("setup", "proof.json").fullAt) < 60_000);
  });
});
