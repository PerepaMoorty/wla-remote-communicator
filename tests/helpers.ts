import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

// Not in the Windows temp folder, because AppData is always secured and the path checks would refuse it
const BASE = join(import.meta.dirname, "..", "node_modules", ".cache", "wla-tests");

/** An empty folder that is deleted when the test ends. */
export function testFolder(t: Pick<TestContext, "after">): string {
  mkdirSync(BASE, { recursive: true });
  const folder = mkdtempSync(join(BASE, "t-"));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return folder;
}
