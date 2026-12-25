import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createRunner } from "../../packages/runner/src/runner.ts";
import { testFolder } from "../helpers.ts";

// Filled by packages/runner/install-packages.ps1 and install-libreoffice.ps1
export const CACHE = join(import.meta.dirname, "..", "..", "node_modules", ".cache");
export const PACKAGES = join(CACHE, "wla-packages");
export const limits = { minutes: 1, memoryGB: 2, diskGB: 1 };

export function runnerFor(t: Pick<TestContext, "after">, internet = false) {
  const folder = testFolder(t);
  const jobs = join(folder, "jobs");
  mkdirSync(jobs);
  return { runner: createRunner({ root: CACHE, jobs, packages: PACKAGES }, internet), jobs, folder };
}

export function jobFolder(jobs: string, code?: string): string {
  const folder = mkdtempSync(join(jobs, "job-"));
  mkdirSync(join(folder, "in"));
  mkdirSync(join(folder, "out"));
  if (code !== undefined) writeFileSync(join(folder, "main.py"), code);
  return folder;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForFile(path: string): Promise<string> {
  for (let i = 0; i < 150; i++) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (text) return text;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`${path} did not appear`);
}

// Started on its own by one test: a runner process that is killed in the middle of a job
if (process.argv[1] === import.meta.filename) {
  const [jobs, folder] = process.argv.slice(2) as [string, string];
  await createRunner({ root: CACHE, jobs, packages: PACKAGES }, false).run({ jobId: "a", folder, internet: false, ...limits });
}
