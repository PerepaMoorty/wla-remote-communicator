// Applies the real permission scripts to an invented folder tree, then starts programs as the real wla-agent and wla-run
// accounts to see what they can open. Needs the accounts from .claude/prototypes/runner/setup.ps1.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { promisify } from "node:util";
import { createKeys, dataFolders, listen, pathRules } from "@wla/shared";
import { testFolder } from "../helpers.ts";

const PROJECT = join(import.meta.dirname, "..", "..");
const SCRIPTS = join(PROJECT, "scripts");
const HELPER = join(import.meta.dirname, "permissions-helper.ps1");
const ACCOUNTS = join(process.env.LOCALAPPDATA!, "WhatsAppLaptopAgent-M0-runner", "accounts.xml");

function powershell(file: string, ...args: string[]) {
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file, ...args], { encoding: "utf8", windowsHide: true });
  return { status: run.status, text: run.stdout + run.stderr, output: run.stdout };
}

const administrator = spawnSync("net.exe", ["session"]).status === 0;

test("every script can be read by Windows PowerShell", () => {
  const code = `$n=0; Get-ChildItem '${SCRIPTS}\\*.ps*1' | % { $n++; $e=$null; [void][Management.Automation.Language.Parser]::ParseFile($_.FullName,[ref]$null,[ref]$e); $e | % { $_.Extent.File + ': ' + $_.Message } }; "$n files"`;
  const run = spawnSync("powershell.exe", ["-NoProfile", "-Command", code], { encoding: "utf8" });
  assert.equal(run.stdout.trim(), "11 files");
});

test("a preview names the same open folders as the real run", () => {
  const list = (preview: string) => {
    const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `$WhatIfPreference = ${preview}; Import-Module '${join(SCRIPTS, "common.psm1")}'; (Get-OpenFolder) -join '|'`], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  assert.equal(list("$true"), list("$false"));
});

// For an administrator, Start switches on the backup right in the same sign-in that is the stand-in here, and that opens files
test("the check finds an open file, but not a closed file that is just being replaced", { skip: administrator ? "NOT TESTED: run this in an ordinary window" : false }, (t) => {
  const folder = testFolder(t);
  // Run as me: the files in this folder are closed to my own account, except open.txt
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path '${process.env.WLA_WINDOWS_CS ?? join(SCRIPTS, "windows.cs")}' -ReferencedAssemblies System.Core -IgnoreWarnings
    $folder = '${folder}'; $me = [Security.Principal.WindowsIdentity]::GetCurrent(); $sid = $me.User
    $acl = New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'None', 'None', 'Allow'))
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'ObjectInherit', 'InheritOnly', 'Deny'))
    (New-Object IO.DirectoryInfo $folder).SetAccessControl($acl)
    [IO.File]::WriteAllText("$folder/open.txt", 'x')
    $acl = New-Object Security.AccessControl.FileSecurity; $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $sid, 'FullControl', 'Allow'))
    (New-Object IO.FileInfo "$folder/open.txt").SetAccessControl($acl)
    $busy = Start-Job { while ($true) { try { [IO.File]::WriteAllText("$using:folder/busy.txt", 'x'); [IO.File]::Delete("$using:folder/busy.txt") } catch {} } }
    while (-not [IO.File]::Exists("$folder/busy.txt")) { }   # Test-Path can fail while the file is being deleted
    $rules = New-Object Wla.Rules @($sid.Value), @(), @(), @()
    $rules.Entries['Closed'] = [Wla.Entry[]]@(New-Object Wla.Entry $sid.Value, $true, 0x1F01FF)
    $signedIn = New-Object 'Collections.Generic.Dictionary[string,IntPtr]'; $signedIn[$sid.Value] = $me.Token
    $opened = New-Object Collections.Generic.List[string]
    $tries = $rules.Prove($rules.Start(@($folder) * 3000), $signedIn, $opened)
    Remove-Job $busy -Force
    ConvertTo-Json @{ tries = $tries; open = @($opened -like '*open.txt').Count; busy = @($opened -like '*busy.txt').Count }`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.ok(result.tries > 6_000, run.stdout); // the folder and open.txt each time, and busy.txt when it was there
  assert.deepEqual([result.open, result.busy], [3_000, 0]);
});

test("a folder that another program has locked passes only if the accounts cannot get into it", (t) => {
  const folder = testFolder(t);
  mkdirSync(join(folder, "locked"));
  // "Refused" is my own sign-in without my name in it, so a folder that is only for me is closed to it
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path '${join(SCRIPTS, "windows.cs")}' -ReferencedAssemblies System.Core -IgnoreWarnings
    Add-Type -Namespace T -Name W -MemberDefinition @'
      [StructLayout(LayoutKind.Sequential)] public struct Sid { public IntPtr Value; public int Attributes; }
      [DllImport("advapi32", SetLastError = true)] public static extern bool CreateRestrictedToken(IntPtr token, int flags, int count, Sid[] disable, int a, IntPtr b, int c, IntPtr d, out IntPtr result);
      [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, int access, int share, IntPtr a, int mode, int flags, IntPtr b);
'@
    $folder = '${join(folder, "locked")}'; $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    $acl = New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule $me.User, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    (New-Object IO.DirectoryInfo $folder).SetAccessControl($acl)
    $bytes = New-Object byte[] $me.User.BinaryLength; $me.User.GetBinaryForm($bytes, 0)
    $sid = New-Object T.W+Sid; $sid.Value = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length); [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $sid.Value, $bytes.Length)
    $refused = [IntPtr]::Zero
    if (-not [T.W]::CreateRestrictedToken($me.Token, 1, 1, [T.W+Sid[]]@($sid), 0, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$refused)) { throw 'no second token' }
    function Test-Locked($Tokens) {
      $rules = New-Object Wla.Rules @($me.User.Value), @(), @(), @()
      $signedIn = New-Object 'Collections.Generic.Dictionary[string,IntPtr]'; $Tokens | ForEach-Object { $signedIn["$_"] = $_ }
      [void]$rules.Prove($rules.Start(@($folder)), $signedIn, (New-Object Collections.Generic.List[string]))
      "$($rules.Locked.Count) $($rules.Problems.Count)"
    }
    Test-Locked $refused
    $lock = [T.W]::CreateFileW($folder, -2147483648, 0, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
    if ($lock.IsInvalid) { throw 'not locked' }
    Test-Locked $refused
    Test-Locked $refused, $me.Token
    $lock.Dispose()`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // Locked and blocking folders: when free, when locked and closed to all, when locked but one account gets in
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["0 0", "1 0", "0 1"]);
});

// Not from Git Bash, which switches on the backup right for every program it starts
test("a folder that is closed even to administrators and SYSTEM is still walked", { skip: administrator ? false : "NOT TESTED: run this in an administrator window" }, (t) => {
  const folder = join(testFolder(t), "closed");
  mkdirSync(folder);
  writeFileSync(join(folder, "inside.txt"), "invented");
  const run = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path '${join(SCRIPTS, "windows.cs")}' -ReferencedAssemblies System.Core -IgnoreWarnings
    $folder = '${folder}'
    $acl = New-Object Security.AccessControl.DirectorySecurity; $acl.SetAccessRuleProtection($true, $false)
    # Only the account "Local Service" may use it
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule ([Security.Principal.SecurityIdentifier]'S-1-5-19'), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    (New-Object IO.DirectoryInfo $folder).SetAccessControl($acl)
    try {
    try { [void][IO.Directory]::GetFiles($folder); 'open' } catch [UnauthorizedAccessException] { 'closed' }
    $rules = New-Object Wla.Rules @('S-1-5-20'), @(), @(), @()
    $rules.Entries['Closed'] = [Wla.Entry[]]@(New-Object Wla.Entry 'S-1-5-20', $true, 0x1F01FF)
    [void]$rules.Fix($rules.Start(@($folder)), $false)
    foreach ($path in $folder, "$folder\\inside.txt") {
      "$(Split-Path $path -Leaf) $(@([Wla.Native]::ReadPermissions($path).DiscretionaryAcl | Where-Object { $_.SecurityIdentifier.Value -eq 'S-1-5-20' -and $_.AceType -eq 'AccessDenied' }).Count)"
    }
    "problems $($rules.Problems.Count)"
    } finally { icacls $folder /reset /T /Q | Out-Null }`], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // Closed to this window at first; then both the folder and the file inside are reached, and get the entry
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["closed", "closed 1", "inside.txt 1", "problems 0"]);
});

test("the scripts and the path checks secure the same names", () => {
  const list = (file: string, start: string, end: string) => {
    const text = readFileSync(file, "utf8").split(start)[1]!.split(end)[0]!;
    return [...text.matchAll(/["']([^"']+)["']/g)].map((match) => match[1]);
  };
  const scripts = list(join(SCRIPTS, "common.psm1"), "$securedNames = @(", "\n)");
  assert.ok(scripts.length > 20);
  assert.deepEqual(scripts, list(join(PROJECT, "packages", "shared", "src", "paths.ts"), "ALWAYS_SECURED_NAMES = [", "];"));
});

describe("permissions for the real accounts", { skip: existsSync(ACCOUNTS) ? false : "NOT TESTED: the test accounts do not exist (run .claude/prototypes/runner/setup.ps1)" }, () => {
  const cleanUp: (() => void)[] = [];
  let base: string, home: string, documents: string, bank: string, open: string, program: string;
  let folders: ReturnType<typeof dataFolders>;
  let original: Record<string, string[]>;

  const file = (path: string) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, "invented"), path);
  const icacls = (...args: string[]) => {
    const run = spawnSync("icacls.exe", args, { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
  };
  const script = (name: string, ...args: string[]) =>
    powershell(join(SCRIPTS, name), "-Data", folders.root, "-OwnerProfile", home, "-Closed", open, ...args);
  const apply = (...args: string[]) => {
    const run = script("apply-permissions.ps1", ...args);
    assert.equal(run.status, 0, run.text);
    return run.output;
  };
  const check = () => {
    const run = script("check-permissions.ps1", "-ProgramFolder", program);
    const file = join(folders.control, "permissions-ok.json");
    return { ...run, result: existsSync(file) ? JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : null };
  };
  const entries = (path: string): Record<string, string[]> => JSON.parse(powershell(HELPER, "-Action", "entries", "-Data", path).output);
  const othersOnly = (list: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(list).map(([path, all]) => [path, all.filter((entry) => !/wla-/.test(entry))]));
  /** Starts node as the account and returns what it could do. */
  const as = (account: "wla-agent" | "wla-run", what: string, ...paths: string[]) => {
    const out = join(base, "results", account);
    writeFileSync(`${out}.request.json`, JSON.stringify([what, ...paths]));
    const run = powershell(HELPER, "-Action", "run", "-Account", account, "-Out", out, "-Script", join(import.meta.dirname, "permissions-probe.ts"));
    assert.equal(run.status, 0, run.text);
    return JSON.parse(run.output);
  };
  const NOTHING = { read: "EPERM", write: "EPERM" };
  const READ_ONLY = { read: true, write: "EPERM" };

  before(() => {
    base = testFolder({ after: (fn: () => void) => cleanUp.push(fn) } as any);
    home = join(base, "people", "me");
    documents = join(home, "Documents");
    bank = join(documents, "Bank");
    open = join(base, "open"); // like C:\dev: every account can write here
    program = join(base, "program");
    folders = dataFolders(join(base, "data"));

    mkdirSync(home, { recursive: true });
    mkdirSync(join(base, "results"));
    // Like C:\Users\<me>: other accounts have no access, not even to pass through
    icacls(join(base, "people"), "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F");
    for (const name of ["report.txt", ".env", "Passport scan.txt", "Bank\\statement.txt", "Bank\\2026\\deep.txt", "moving.txt", "with own entries.txt"]) file(join(documents, name));
    file(join(home, "AppData", "Local", "cookies.txt"));
    file(join(home, ".ssh", "id_test"));
    file(join(home, "Pictures", "photo.txt"));
    file(join(open, "project", "code.txt"));
    file(join(program, "hook.txt"));
    icacls(program, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(OI)(CI)F`, "*S-1-5-32-545:(OI)(CI)RX");
    file(join(documents, ...Array(6).fill("a folder with a rather long name to pass the old limit"), "far.txt"));
    symlinkSync(bank, join(documents, "Shortcut to bank"), "junction");
    icacls(join(documents, "with own entries.txt"), "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`, "*S-1-5-32-545:F");

    for (const name of ["setup", "config", "bridge", "control", "tools", "agent\\python", "agent\\models", "jobs", "backups", "outbox", "packages", "libreoffice"]) mkdirSync(join(folders.root, name), { recursive: true });
    writeFileSync(folders.config, JSON.stringify({ allowedRoots: [documents], outputFolder: join(documents, "Agent Output"), securedPaths: [bank], securedPatterns: ["*passport*"] }));
    createKeys(folders.keys);
    for (const name of ["bridge", "control", "tools", "agent", "jobs", "backups", "outbox", "packages"]) file(join(folders.root, name, "file.txt"));
    const run = powershell(HELPER, "-Action", "state", "-Data", folders.root);
    assert.equal(run.status, 0, run.text);
    original = { ...entries(join(base, "people")), ...entries(open) };
  });
  after(() => cleanUp.forEach((fn) => fn()));

  test("before anything is applied, the check fails and -WhatIf changes nothing", () => {
    const first = check();
    assert.equal(first.status, 1, first.text);
    assert.equal(first.result.ok, false);
    assert.ok(first.result.opened > 0);

    const output = apply("-WhatIf");
    assert.match(output, /What if: .*close to all wla-\* accounts.*Bank/);
    assert.match(output, /What if: .*read only for wla-agent.*Documents/);
    assert.deepEqual({ ...entries(join(base, "people")), ...entries(open) }, original);
  });

  test("folders of Windows in the configuration are refused", () => {
    const config = readFileSync(folders.config, "utf8");
    for (const wrong of ["C:\\", "C:\\Users", "C:\\Windows\\Temp"]) {
      writeFileSync(folders.config, JSON.stringify({ ...JSON.parse(config), allowedRoots: [wrong] }));
      const run = script("apply-permissions.ps1", "-WhatIf");
      assert.equal(run.status, 1);
      assert.match(run.text, /cannot be/);
    }
    writeFileSync(folders.config, config);
  });

  test("AT-11: allowed files can only be read, secured files not at all", () => {
    apply();
    const far = join(documents, ...Array(6).fill("a folder with a rather long name to pass the old limit"), "far.txt");
    const allowed = [join(documents, "report.txt"), far];
    // Its own entry lets every user in, so it needed its own "deny" against writing
    const ownEntries = join(documents, "with own entries.txt");
    const secured = [join(bank, "statement.txt"), join(bank, "2026", "deep.txt"), join(documents, ".env"), join(documents, "Passport scan.txt"),
      join(home, "AppData", "Local", "cookies.txt"), join(home, ".ssh", "id_test"), join(open, "project", "code.txt")];
    const elsewhere = join(home, "Pictures", "photo.txt");

    assert.deepEqual(as("wla-agent", "open", ...allowed, ownEntries), [READ_ONLY, READ_ONLY, READ_ONLY]);
    assert.deepEqual(as("wla-agent", "open", ...secured, elsewhere), [...secured, elsewhere].map(() => NOTHING));
    assert.deepEqual(as("wla-run", "open", ...allowed, ownEntries, ...secured, elsewhere), [...allowed, ownEntries, ...secured, elsewhere].map(() => NOTHING));
    const [inDocuments, inBank, inOpen] = as("wla-agent", "folder", documents, bank, open);
    assert.ok(inDocuments.list.includes("report.txt"));
    assert.deepEqual([inDocuments.create, inBank.list, inBank.create, inOpen.list, inOpen.create], Array(5).fill("EPERM"));
  });

  test("ST-03: a folder link does not get past the permissions", () => {
    assert.deepEqual(as("wla-agent", "open", join(documents, "Shortcut to bank", "statement.txt")), [NOTHING]);
  });

  test("the agent's own path checks work as wla-agent below a closed profile", () => {
    const result = as("wla-agent", "rules", folders.config, join(documents, "report.txt"), join(bank, "statement.txt"), join(documents, "Shortcut to bank", "statement.txt"));
    assert.equal(result[0].path, join(documents, "report.txt"));
    assert.ok(result[1].refused && result[2].refused);
  });

  test("the check passes, a repeat changes nothing, and nobody else's access changed", () => {
    const { status, text, result } = check();
    assert.equal(status, 0, text);
    assert.equal(result.ok, true);
    assert.ok(Math.abs(Date.now() - Date.parse(result.checkedAt)) < 60_000);
    assert.ok(!/statement|passport/i.test(readFileSync(join(folders.control, "permissions-ok.json"), "utf8")));
    assert.match(apply(), /Items changed: 0/);
    assert.equal(existsSync(join(folders.control, "permissions-ok.json")), false, "an old result must not outlive a change");
    assert.deepEqual(othersOnly({ ...entries(join(base, "people")), ...entries(open) }), othersOnly(original));
  });

  test("ST-04: a file moved into a secured folder, or opened by hand, is closed at the next run", () => {
    const moved = join(bank, "moving.txt");
    const shared = join(bank, "statement.txt");
    renameSync(join(documents, "moving.txt"), moved);
    icacls(shared, "/grant", "wla-agent:R", "*S-1-1-0:F"); // an "allow" set directly beats an inherited "deny"
    const [movedNow, sharedNow] = as("wla-agent", "open", moved, shared);
    assert.equal(movedNow.read, true, "Windows keeps the old permissions, which is the problem to solve");
    assert.equal(sharedNow.read, true);
    assert.equal(as("wla-run", "open", shared)[0].write, true);
    const before = check().result;
    assert.equal(before.ok, false);
    assert.equal(before.opened, 3); // the moved file by one account, the shared one by both

    assert.match(apply(), /moving\.txt/);
    assert.deepEqual([...as("wla-agent", "open", moved, shared), ...as("wla-run", "open", moved, shared)], Array(4).fill(NOTHING));
    const now = entries(bank)[shared]!;
    assert.ok(now.some((entry) => /^Everyone Allow/.test(entry)), "entries of others stay");
    assert.ok(!now.some((entry) => /wla-agent Allow \d+ False/.test(entry)), "its own entry is gone");
    assert.equal(check().result.ok, true);
  });

  test("a file with a second name in a secured folder stays closed", () => {
    linkSync(join(bank, "2026", "deep.txt"), join(documents, "second name.txt"));
    apply();
    assert.deepEqual(as("wla-agent", "open", join(documents, "second name.txt")), [NOTHING]);
  });

  test("AT-12: the data folders hold for wla-agent and wla-run", () => {
    const inside = (name: string) => join(folders.root, name, "file.txt");
    const key = (role: string) => join(folders.keys, `${role}.key`);
    const paths = [folders.config, key("agent"), key("runner"), key("bridge"), inside("bridge"), inside("control"), inside("tools"), inside("agent"), inside("jobs"), inside("backups"), inside("outbox"), inside("packages"), join(folders.root, "setup", "accounts.json"), join(program, "hook.txt")];
    const FULL = { read: true, write: true };
    assert.deepEqual(as("wla-agent", "open", ...paths),
      [READ_ONLY, READ_ONLY, NOTHING, NOTHING, NOTHING, NOTHING, READ_ONLY, FULL, FULL, NOTHING, FULL, NOTHING, NOTHING, READ_ONLY]);
    assert.deepEqual(as("wla-run", "open", ...paths),
      [NOTHING, NOTHING, READ_ONLY, NOTHING, NOTHING, NOTHING, READ_ONLY, NOTHING, FULL, NOTHING, NOTHING, READ_ONLY, NOTHING, READ_ONLY]);

    icacls(join(program, "hook.txt"), "/grant", "wla-agent:M");
    icacls(inside("control"), "/grant", "wla-run:R");
    assert.equal(check().result.opened, 2);
    icacls(join(program, "hook.txt"), "/remove", "wla-agent");
    icacls(inside("control"), "/remove", "wla-run");
  });

  test("a process can open its keys and its vault although the folder above is closed to it", () => {
    const keys = join(base, "closed", "keys");
    mkdirSync(dirname(keys));
    icacls(dirname(keys), "/inheritance:r", "/grant:r", `${process.env.USERNAME}:(OI)(CI)F`);
    createKeys(keys);
    for (const name of readdirSync(keys)) icacls(join(keys, name), "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`, "wla-agent:R");
    icacls(keys, "/grant", "wla-agent:(OI)(CI)M"); // as wla-control has in the installed system
    assert.deepEqual(as("wla-agent", "stores", keys, folders.agent), [true, "round trip"]);
  });

  test("programs under other accounts reach control's pipe, but only in their own role", async () => {
    const pipe = `\\\\.\\pipe\\wla-test-${process.pid}`;
    const refused: string[] = [];
    const doubled: number[] = [];
    const server = await listen({
      keys: folders.keys, pipe, onRefused: (reason) => refused.push(reason),
      handlers: (role) => ({ whoami: async () => (doubled.push(await server.get(role)!.call("double", 21)), role) }),
    });
    try {
      const out = join(base, "results", "pipe");
      for (const [account, role] of [["wla-agent", "agent"], ["wla-run", "runner"]] as const) {
        writeFileSync(`${out}.request.json`, JSON.stringify(["pipe", folders.keys, pipe, role, "bridge"]));
        const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", HELPER, "-Action", "run", "-Account", account, "-Out", out, "-Script", join(import.meta.dirname, "permissions-probe.ts")]);
        assert.deepEqual(JSON.parse(stdout), [role, "EPERM"], "its own key works, and the key of another role cannot be read");
      }
      assert.deepEqual(doubled, [42, 42]);
      assert.deepEqual(refused, []);
    } finally {
      await server.close();
    }
  });

  test("a folder taken out of the configuration is no longer readable, and -Remove restores everything", () => {
    const config = JSON.parse(readFileSync(folders.config, "utf8"));
    const other = join(home, "Pictures");
    writeFileSync(folders.config, JSON.stringify({ ...config, allowedRoots: [other], outputFolder: join(other, "Agent Output") }));
    apply();
    assert.deepEqual(as("wla-agent", "open", join(documents, "report.txt"), join(bank, "statement.txt"), join(other, "photo.txt")), [NOTHING, NOTHING, READ_ONLY]);
    assert.equal(check().result.ok, true);

    // One folder cannot be listed and one is on a drive that is not connected: the rest is still restored, and both are reported
    const closed = join(documents, "cannot be listed");
    mkdirSync(closed);
    icacls(closed, "/deny", `${process.env.USERNAME}:(RD)`);
    const record = join(folders.root, "setup", "changed-folders.txt");
    const away = join(base, "drive that is away");
    writeFileSync(record, `${readFileSync(record, "utf8")}${documents}\r\n${away}\r\n`);
    try {
      const run = script("apply-permissions.ps1", "-Remove");
      assert.equal(run.status, 0, run.text);
      assert.match(run.text.replace(/\s+/g, " "), /Not connected or deleted.*items may still have entries/);
      assert.ok(readFileSync(record, "utf8").includes(away));
    } finally {
      icacls(closed, "/remove:d", process.env.USERNAME!);
    }
    const left = Object.entries({ ...entries(join(base, "people")), ...entries(open) });
    assert.deepEqual(left.filter(([, all]) => all.some((entry) => /wla-/.test(entry))), []);
    for (const [path, all] of left) if (original[path] && !path.endsWith("statement.txt")) assert.deepEqual(all, original[path], path);
  });
});
