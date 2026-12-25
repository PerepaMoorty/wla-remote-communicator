import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, type TestContext } from "node:test";
import { configSchema, type Config } from "@wla/shared";
import { openIndex, type FileIndex } from "../../packages/agent/src/indexer.ts";
import { startWorker, type Worker } from "../../packages/agent/src/worker.ts";

export const CACHE = join(import.meta.dirname, "..", "..", "node_modules", ".cache");
export const PYTHON = join(CACHE, "wla-python", "Scripts", "python.exe");
const MODELS = join(CACHE, "wla-models");
type Cleanup = Pick<TestContext, "after">;

/** Cleans up in reverse order, so the index and the worker are closed before their folder is deleted. */
export function lastFirst(t: { after: (done: () => void) => void }): Cleanup {
  const steps: (() => void)[] = [];
  t.after(() => steps.reverse().forEach((step) => step()));
  return { after: (step: () => void) => steps.push(step) } as unknown as Cleanup;
}
/** Pass this instead of a test's own `t` for things that every test in the file uses. */
export const wholeFile = lastFirst({ after: (done) => after(done) });

/** The real Python worker with the real models. Fails, and does not skip, when they are not installed. */
export function testWorker(t: Cleanup): Worker {
  for (const needed of [PYTHON, join(MODELS, "voice", "model.bin"), join(MODELS, "pictures", "vision_model.onnx")]) {
    assert.ok(existsSync(needed), `${needed} is missing. Run: packages\\agent\\python\\install.ps1 -Tests ` +
      "-Target node_modules\\.cache\\wla-python -Models node_modules\\.cache\\wla-models");
  }
  const worker = startWorker({ python: PYTHON, modelFolder: MODELS });
  t.after(() => worker.close());
  return worker;
}

/** Runs one of the scripts in tests/fixtures, which make the test files. */
export function makeFixtures(script: string, input: unknown): string {
  return execFileSync(PYTHON, ["-X", "utf8", join(import.meta.dirname, "..", "fixtures", script)], {
    input: JSON.stringify(input), encoding: "utf8", windowsHide: true, maxBuffer: 1e8,
  });
}

export const testConfig = (files: string, extra: Partial<Config> = {}): Config =>
  configSchema.parse({ allowedRoots: [files], outputFolder: join(files, "Agent Output"), ...extra });

export function testIndex(t: Cleanup, file: string, config: Config, worker: Worker): FileIndex {
  const index = openIndex({ file, config, worker });
  t.after(() => index.close());
  return index;
}
