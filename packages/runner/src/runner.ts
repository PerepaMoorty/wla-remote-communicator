import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { hashFolder, isInside, isRunnableType, realPath, ShownError, type Folders, type JobOutput, type JobResult, type RunnerHandlers } from "@wla/shared";

const PYTHON = "C:\\Program Files\\Python314\\python.exe";
const DEFENDER = "C:\\Program Files\\Windows Defender\\MpCmdRun.exe";
const LAUNCHER = join(import.meta.dirname, "launch.py");
const MAX_TEXT = 20_000;
const MAX_OUTPUTS = 1_000;
const DOWNLOAD_MB = 1_000;

// These run in the container, after the preparation in launch.py
const RUN_MAIN = `
program, *packages = sys.argv[1:]
sys.argv = [os.path.join(program, "main.py")]
sys.path[:0] = [program]
sys.path += packages
import runpy
runpy.run_path(sys.argv[0], run_name="__main__")
`;
const RUN_PIP = `
import runpy
runpy.run_module("pip", run_name="__main__", alter_sys=True)
`;

type Limits = { minutes: number; memoryGB: number; diskGB: number };
type Launch = Limits & { folder: string; readOnly?: string[]; internet: boolean; code: string; args: string[] };
type Launched = { exitCode: number; stopped: "time" | "disk" | "cancelled" | null; output: string; outputCut: boolean; errors: string; memoryFull: boolean };
type Job<K extends keyof RunnerHandlers> = Parameters<RunnerHandlers[K]>[0];

const failed = (problem: string): JobResult => ({ ok: false, text: "", outputs: [], problem });

/** Everything below a folder. Links are listed but never followed. */
function* walk(folder: string): Generator<{ path: string; kind: "file" | "folder" | "link" }> {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      yield { path, kind: "folder" };
      yield* walk(path);
    } else yield { path, kind: entry.isFile() ? "file" : "link" };
  }
}

function listOutputs(folder: string): JobOutput[] {
  const out = join(folder, "out");
  // The program may have replaced the folder with a link. lstat does not recognise links made inside a container.
  if (!readdirSync(folder, { withFileTypes: true }).some((entry) => entry.name === "out" && entry.isDirectory())) return [];
  const outputs: JobOutput[] = [];
  for (const { path, kind } of walk(out)) {
    if (kind !== "file") continue;
    if (outputs.length === MAX_OUTPUTS) throw new ShownError(`The program made more than ${MAX_OUTPUTS} files. It should put them in one zip file.`);
    outputs.push({ name: relative(out, path).replaceAll("\\", "/"), path, size: lstatSync(path).size });
  }
  return outputs;
}

/** Why a job did not succeed, with the end of its error output for whoever fixes the code. */
function problemWith(result: Launched, limits: Limits): string | null {
  const errors = result.errors.trim().slice(-3_000);
  const details = errors ? `\nThe end of its error output:\n${errors}` : "";
  if (result.stopped === "cancelled") return "The job was stopped.";
  if (result.stopped === "time") return `The program was still running after ${limits.minutes} minutes, so it was stopped.${details}`;
  if (result.stopped === "disk") return `The program wrote more than ${limits.diskGB} GB, so it was stopped.${details}`;
  if (result.exitCode === 0) return null;
  if (result.memoryFull || errors.includes("MemoryError")) return `The program needed more than ${limits.memoryGB} GB of memory.${details}`;
  return `The program stopped with an error (exit code ${result.exitCode}).${details}`;
}

/** `internet` is true only for the process that runs under the account with internet access. */
export function createRunner(folders: Pick<Folders, "root" | "jobs" | "packages">, internet: boolean) {
  const running = new Map<ChildProcess, string>(); // launcher -> job ID; one request can have several jobs
  let kills = 0;

  /** Checks a job folder. Its permissions are about to be changed, so it must really be a job folder and hold no links. */
  function checkFolder(folder: string): string {
    const real = realPath(folder);
    const jobs = realPath(folders.jobs);
    if (real === jobs || !isInside(real, jobs) || !lstatSync(real).isDirectory()) throw new ShownError("That is not a job folder.");
    for (const { kind } of walk(real)) if (kind === "link") throw new ShownError("The job folder contains a link, so the job was not run.");
    return real;
  }

  function freshFolders(folder: string): void {
    for (const name of ["out", "tmp"]) {
      rmSync(join(folder, name), { recursive: true, force: true });
      mkdirSync(join(folder, name));
    }
  }

  async function launch(jobId: string, job: Launch): Promise<Launched> {
    if (job.internet && !internet) throw new ShownError("This runner has no internet access.");
    const seconds = job.minutes * 60;
    const env = {
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      LOCALAPPDATA: job.folder, // Windows cannot start a container without it
      USERPROFILE: job.folder,
      MPLBACKEND: "Agg", // matplotlib draws to files, not to a window
      SSL_CERT_FILE: join(folders.packages, "certifi", "cacert.pem"), // the container cannot use the certificates in Windows
      LIBREOFFICE: join(folders.root, "libreoffice"),
    };
    const spec = {
      folder: job.folder, readOnly: job.readOnly ?? [], internet: job.internet, code: job.code, args: job.args, env,
      seconds, memoryMB: Math.round(job.memoryGB * 1024), diskMB: Math.round(job.diskGB * 1024),
    };
    const child = spawn(PYTHON, ["-I", LAUNCHER], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    running.set(child, jobId);
    // The launcher keeps the time limit itself. This only catches a launcher that hangs; Windows then ends the job.
    const timer = setTimeout(() => child.kill(), (seconds + 60) * 1000);
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let text = "";
        child.stdout!.setEncoding("utf8").on("data", (data: string) => (text += data));
        child.on("error", reject);
        child.on("close", () => resolve(text));
        child.stdin!.on("error", () => {}); // it ended before reading everything; the missing result says so
        child.stdin!.write(JSON.stringify(spec) + "\n"); // left open: closing it stops the job
      });
      const result = line ? JSON.parse(line) : { failed: "the launcher stopped without an answer" };
      if (result.failed) throw new Error(`The job could not be started: ${result.failed}`);
      return result;
    } finally {
      clearTimeout(timer);
      running.delete(child);
      rmSync(join(job.folder, "tmp"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  async function run(p: Job<"run">): Promise<JobResult> {
    const folder = checkFolder(p.folder);
    const killsBefore = kills;
    let program = folder;
    let work = folder;
    try {
      if (p.jobHash) {
        // I approved exactly these files for the internet, so they are run from a copy that the agent cannot change
        work = mkdtempSync(join(tmpdir(), "wla-job-"));
        cpSync(folder, work, { recursive: true, filter: (path) => !["out", "tmp"].includes(relative(folder, path)) });
        if ((await hashFolder(work)) !== p.jobHash) return failed("The files changed after you approved them, so nothing was run.");
        program = work;
      }
      if (p.toolFolder) {
        // Copied out of reach of the agent, then checked, so nothing can change between the check and the run
        program = mkdtempSync(join(tmpdir(), "wla-tool-"));
        cpSync(p.toolFolder, program, { recursive: true, dereference: true });
        if (!p.toolHash || (await hashFolder(program)) !== p.toolHash) return failed("The tool's files are not the ones that were approved, so it was not run.");
      }
      if (!existsSync(join(program, "main.py"))) return failed("There is no main.py to run.");
      freshFolders(work);
      if (kills !== killsBefore) return failed("The job was stopped."); // stopped while the tool was being checked
      const result = await launch(p.jobId, {
        ...p, folder: work, readOnly: program === work ? [] : [program],
        code: RUN_MAIN, // A saved tool brings its extra packages along, covered by its approved hash, and never uses those of the job
        args: [program, join(program, "packages"), folders.packages],
      });
      if (work !== folder) {
        rmSync(join(folder, "out"), { recursive: true, force: true });
        mkdirSync(join(folder, "out"));
        for (const { name, path } of listOutputs(work)) {
          mkdirSync(dirname(join(folder, "out", name)), { recursive: true });
          copyFileSync(path, join(folder, "out", name));
        }
      }
      const text = result.output.trim();
      const cut = result.outputCut || text.length > MAX_TEXT;
      const problem = problemWith(result, p);
      return {
        ok: !problem,
        text: cut ? `${text.slice(0, MAX_TEXT)}\n[Cut after ${MAX_TEXT} characters]` : text,
        outputs: problem ? [] : listOutputs(folder),
        problem,
      };
    } finally {
      for (const copy of new Set([program, work])) if (copy !== folder) rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  async function addPackage(p: Job<"addPackage">): Promise<{ ok: boolean; message: string }> {
    if (!/^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i.test(p.name)) return { ok: false, message: "That is not a plain package name." };
    if (!/^\d+(\.\d+)*((a|b|rc)\d+)?(\.post\d+)?$/.test(p.version)) return { ok: false, message: "That is not an exact version number." };
    // pip works in a folder of its own, so it cannot reach the files of the job
    const folder = checkFolder(p.folder);
    const staging = join(folder, "packages.new");
    const target = join(staging, "packages");
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(join(staging, "tmp"), { recursive: true });
    try {
      const limits = { minutes: 5, memoryGB: 2, diskGB: 2 };
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
      const result = await launch(p.jobId, {
        ...limits, folder: staging, internet: true, code: RUN_PIP,
        // Ready-built packages only, so nothing in them runs now; harmful releases are usually found within days
        args: ["install", "--isolated", "--no-input", "--disable-pip-version-check", "--no-cache-dir", "--quiet", "--quiet",
          "--only-binary", ":all:", "--uploaded-prior-to", weekAgo, "--target", target, `${p.name}==${p.version}`],
      });
      const problem = problemWith(result, limits);
      if (problem) return { ok: false, message: `${p.name} ${p.version} was not installed. It must have a ready-built version for this laptop that is at least a week old.\n${problem}` };
      const installed = readdirSync(target).filter((name) => name.endsWith(".dist-info")).map((name) => name.slice(0, -10).replace("-", " "));
      cpSync(target, join(folder, "packages"), { recursive: true });
      return { ok: true, message: `This job can now use: ${installed.join(", ")}.` };
    } finally {
      rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  async function download(p: Job<"download">): Promise<JobResult> {
    const folder = checkFolder(p.folder);
    freshFolders(folder);
    const refuse = (problem: string): JobResult => {
      rmSync(join(folder, "out"), { recursive: true, force: true });
      return failed(problem);
    };
    const limits = { minutes: 10, memoryGB: 1, diskGB: (DOWNLOAD_MB + 100) / 1024 };
    const result = await launch(p.jobId, {
      ...limits, folder, internet: true,
      code: readFileSync(join(import.meta.dirname, "download.py"), "utf8"), args: [p.url, String(DOWNLOAD_MB)],
    });
    const problem = problemWith(result, limits);
    if (problem) return refuse(problem);
    const report: { problem?: string; contains?: string[] } = JSON.parse(result.output);
    if (report.problem) return refuse(report.problem);
    const outputs = listOutputs(folder);
    const file = outputs[0];
    if (!file || outputs.length !== 1) return refuse("Nothing was downloaded.");
    if (isRunnableType(file.name)) return refuse(`${file.name} is a script or program, so it was refused.`);
    if (report.contains?.some(isRunnableType)) return refuse(`${file.name} contains a script or program, so it was refused.`);
    if (!(await scan(file.path))) return refuse(`Windows Security did not pass ${file.name}, so it was deleted.`);
    return { ok: true, text: `Downloaded ${file.name}.`, outputs, problem: null };
  }

  return {
    run,
    addPackage,
    download,
    kill: ({ jobId }: Job<"kill">): void => {
      kills++;
      for (const [child, id] of running) if (!jobId || id === jobId) child.stdin!.end();
    },
  };
}

/** True only if Windows Security scanned the file and found nothing. */
export const scan = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    execFile(DEFENDER, ["-Scan", "-ScanType", "3", "-DisableRemediation", "-File", path], { windowsHide: true, timeout: 300_000 }, (error) => resolve(!error));
  });
