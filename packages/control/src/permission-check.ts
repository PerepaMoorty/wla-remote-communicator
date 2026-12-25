import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Folders } from "@wla/shared";

const MAX_AGE_HOURS = 25; // the check runs at every start and once a day

/** Why the agent must not run, or null. A check from before `since` does not count. Development folders, set with WLA_DATA, have no separate accounts to check. */
export function permissionProblem(folders: Folders, since = 0): string | null {
  if (process.env.WLA_DATA) return null;
  try {
    const result = JSON.parse(readFileSync(join(folders.control, "permissions-ok.json"), "utf8").replace(/^\uFEFF/, "")) as { ok: boolean; checkedAt: string };
    if (result.ok !== true) return "the permission check found secured data that can be opened";
    if (Date.parse(result.checkedAt) < since) return "the permission check has not run since the laptop started";
    const age = (Date.now() - Date.parse(result.checkedAt)) / 3_600_000;
    return age >= 0 && age <= MAX_AGE_HOURS ? null : "the permission check has not run in the last day";
  } catch {
    return "the permission check has not run yet";
  }
}
