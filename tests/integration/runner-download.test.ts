import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { scan } from "../../packages/runner/src/runner.ts";
import { testFolder } from "../helpers.ts";
import { jobFolder, limits, runnerFor } from "./runner-helpers.ts";

const DOWNLOAD = join(import.meta.dirname, "..", "..", "packages", "runner", "src", "download.py");

/** Runs lines of Python against the functions of download.py, outside the container. */
async function python(cwd: string, code: string): Promise<any> {
  const start = `import io, json, os, sys\nsource = open(sys.argv[1], encoding="utf-8").read()\nexec(compile(source.replace('if __name__ ==', 'if "test" =='), "download.py", "exec"))\n`;
  const { stdout } = await promisify(execFile)("C:\\Program Files\\Python314\\python.exe", ["-I", "-X", "utf8", "-c", start + code, DOWNLOAD], { cwd });
  return JSON.parse(stdout);
}

test("local and private addresses are recognised, in every form", async (t) => {
  const refused = ["127.0.0.1", "0.0.0.0", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "224.0.0.1", "::1", "::",
    "fe80::1", "fc00::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:192.168.1.1", "64:ff9b::c0a8:101", "2002:7f00:1::"];
  const allowed = ["1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:1.1.1.1"];
  const result = await python(testFolder(t), `print(json.dumps({a: is_public(a) for a in ${JSON.stringify([...refused, ...allowed])}}))`);
  assert.deepEqual(result, Object.fromEntries([...refused.map((a) => [a, false]), ...allowed.map((a) => [a, true])]));
});

test("programs and scripts are recognised by their content, also inside archives", async (t) => {
  const result = await python(testFolder(t), `
import zipfile, tarfile
def zipped(name, content):
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w") as archive: archive.writestr(name, content)
    return file.getvalue()
def tarred(name, content):
    file = io.BytesIO()
    with tarfile.open(fileobj=file, mode="w:gz") as archive:
        entry = tarfile.TarInfo(name); entry.size = len(content); archive.addfile(entry, io.BytesIO(content))
    return file.getvalue()
files = {
    "program.pdf": b"MZ\\x90\\0", "unix.txt": b"\\x7fELF", "script.txt": b"#!/bin/sh", "batch.txt": b"\\r\\n@ECHO off", "wide.txt": "\\ufeff@echo off".encode("utf-16-le"),
    "link.txt": b"[InternetShortcut]", "app.html": b"<!-- x --><hta:application>", "setup.doc.pdf": b"\\xd0\\xcf\\x11\\xe0", "a.7z": b"7z\\xbc\\xaf\\x27\\x1c",
    "exe.zip": zipped("notes.txt", b"MZ\\x90\\0"), "exe.tar.gz": tarred("notes.txt", b"MZ\\x90\\0"), "macro.docx": zipped("word/vbaProject.bin", b"x"),
    "broken.zip": zipped("a.txt", b"hello")[:-30],
    "plain.txt": b"hello", "page.html": b"<!doctype html><script>1</script>", "old.doc": b"\\xd0\\xcf\\x11\\xe0", "book.epub": zipped("content.opf", b'<?xml version="1.0"?><package xmlns="x">'),
    "scripts.zip": zipped("folder/run.ps1", b"hello"), "photos.tar.gz": tarred("a.jpg", b"hello"),
}
answers = {}
for name, content in files.items():
    open(name, "wb").write(content)
    try: answers[name] = check_content(name)
    except Refused: answers[name] = "refused"
print(json.dumps(answers))`);
  assert.deepEqual(result, {
    "program.pdf": "refused", "unix.txt": "refused", "script.txt": "refused", "batch.txt": "refused", "wide.txt": "refused",
    "link.txt": "refused", "app.html": "refused", "setup.doc.pdf": "refused", "a.7z": "refused",
    "exe.zip": "refused", "exe.tar.gz": "refused", "macro.docx": "refused",
    "broken.zip": [], // not readable as an archive by anyone
    "plain.txt": [], "page.html": [], "old.doc": [], "book.epub": ["x.opf"],
    "scripts.zip": ["x.ps1"], "photos.tar.gz": ["x.jpg"], // types are checked by the runner
  });
});

test("redirects, size, names and errors, against a real web server", async (t) => {
  const answer: RequestListener = (request, response) => {
    const path = request.url!;
    if (path === "/inside") response.writeHead(302, { location: "/file" }).end();
    else if (path === "/loop") response.writeHead(302, { location: "/loop" }).end();
    else if (path === "/other") response.writeHead(302, { location: "file:///C:/Windows/win.ini" }).end();
    else if (path === "/named") response.writeHead(200, { "content-disposition": "attachment; filename*=UTF-8''..%5C..%5Ca%3Ab%E2%80%AE.txt" }).end("hello");
    else if (path === "/short") (response.writeHead(200, { "content-length": "100" }), response.write("hello"), setTimeout(() => response.destroy(), 200));
    else if (path === "/big") response.writeHead(200).end(Buffer.alloc(2 * 1024 * 1024));
    else if (path === "/file") response.writeHead(200, { "content-type": "application/pdf" }).end("hello");
    else response.writeHead(404).end();
  };
  const server = createServer(answer).listen(0, "127.0.0.1");
  await new Promise((done) => server.once("listening", done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // The address check is relaxed for a chosen number of connections, because the test server is on this laptop
  const result = await python(testFolder(t), `
os.mkdir("out")
check = is_public
def get(path, relaxed):
    global is_public
    left = [relaxed]
    def is_public(address):
        left[0] -= 1
        return left[0] >= 0 or check(address)
    before = set(os.listdir("out"))
    try: main("${base}" + path, 1)
    except (Refused, OSError, http.client.HTTPException) as error: return f"{type(error).__name__}: {error}"
    return sorted(set(os.listdir("out")) - before)
print(json.dumps([get("/file", 0), get("/inside", 1), get("/inside", 2), get("/loop", 99), get("/other", 99), get("/named", 1), get("/short", 1), get("/big", 1), get("/gone", 1)]))`);
  assert.match(result[0], /private network/);
  assert.match(result[1], /private network/); // the second step is checked too
  assert.deepEqual(result[2], ["file.pdf"]);
  assert.match(result[3], /too many times/);
  assert.match(result[4], /Only plain http and https/);
  assert.deepEqual(result[5], ["a_b_.txt"]);
  assert.match(result[6], /halfway|IncompleteRead|ConnectionReset/);
  assert.match(result[7], /larger than 1 MB/);
  assert.match(result[8], /error 404/);
});

test("a real file is downloaded in the container and scanned (FR-38)", async (t) => {
  const { runner, jobs } = runnerFor(t, true);
  const folder = jobFolder(jobs);
  const result = await runner.download({ jobId: "a", folder, url: "https://www.rfc-editor.org/rfc/rfc8999.pdf" });
  assert.equal(result.problem, null);
  assert.deepEqual(result.outputs.map((file) => file.name), ["rfc8999.pdf"]);
  assert.match(readFileSync(result.outputs[0]!.path, "latin1").slice(0, 5), /%PDF-/);
});

test("scripts, local addresses and other schemes are refused, and nothing is kept", async (t) => {
  const { runner, jobs } = runnerFor(t, true);
  const get = async (url: string) => {
    const folder = jobFolder(jobs);
    const result = await runner.download({ jobId: "a", folder, url });
    assert.equal(result.ok, false);
    assert.equal(existsSync(join(folder, "out")), false);
    return result.problem!;
  };
  const [script, local, name, file, noName] = await Promise.all([
    get("https://bootstrap.pypa.io/get-pip.py"), get("http://192.168.1.1/"), get("http://localhost:1/x.pdf"), get("file:///C:/Windows/win.ini"), get("https://does-not-exist.invalid/a.pdf"),
  ]);
  assert.match(script, /script or program/);
  assert.match(local, /private network/);
  assert.match(name, /private network|failed/);
  assert.match(file, /Only plain http and https/);
  assert.match(noName, /failed/);
});

test("Windows Security passes a harmless file, and a scan that fails counts as a refusal", async (t) => {
  const file = join(testFolder(t), "harmless.txt");
  writeFileSync(file, "invented");
  assert.equal(await scan(file), true);
  assert.equal(await scan(`${file}.missing`), false);
});

test("an approved package is installed for one job only (ST-11)", async (t) => {
  const { runner, jobs } = runnerFor(t, true);
  const folder = jobFolder(jobs, "import humanize; print(humanize.__version__, humanize.intcomma(1234567))");
  assert.equal((await runner.run({ jobId: "a", folder, internet: false, ...limits })).ok, false);
  assert.deepEqual(await runner.addPackage({ jobId: "a", folder, name: "humanize", version: "4.14.0" }), { ok: true, message: "This job can now use: humanize 4.14.0." });
  assert.equal((await runner.run({ jobId: "a", folder, internet: false, ...limits })).text, "4.14.0 1,234,567");

  const missing = await runner.addPackage({ jobId: "a", folder, name: "humanize", version: "99.0.0" });
  assert.equal(missing.ok, false);
  assert.match(missing.message, /humanize 99\.0\.0 was not installed/);
  for (const [name, version] of [["../humanize", "4.14.0"], ["humanize --pre", "4.14.0"], ["git+https://example.com/x", "1"], ["-r", "1"], ["humanize", ">=4"], ["humanize", "4.14.0 evil"], ["humanize[x]", "4"]] as const) {
    assert.equal((await runner.addPackage({ jobId: "a", folder, name, version })).ok, false, `${name} ${version}`);
  }
});
