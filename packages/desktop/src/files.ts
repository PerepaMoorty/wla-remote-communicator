import { randomBytes } from "node:crypto";
import { constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { access, chmod, copyFile, link, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { hashFile, isInside, isRunnableType, pathRules, realPath, sha256, type Config, type DesktopHandlers, type Folders } from "@wla/shared";
import type { AsyncDesktop } from "./windows.ts";

/** One change to one file, saved as <id>.json beside the backup "<id> <file name>". */
type Change = {
  id: string; // starts with the time, so names sort by age
  original: string;
  before: string | null; // SHA-256 of the backup, or null if an undo put back a missing file
  after: string; // SHA-256 of the content put in its place
  state: "started" | "done" | "failed";
  undoes?: string; // id of the change that this one reversed
};

type Result<Name extends keyof DesktopHandlers> = ReturnType<DesktopHandlers[Name]>;

/** A refusal with a message that can be shown to me. */
class Refused extends Error {}

const BACKUP_NAME = /^(\d{4}-\d\d-\d\dT)(\d\d)-(\d\d)-(\d\d\.\d{3}Z)-[0-9a-f]{8}(?:\.json|\.json\.tmp| .+)$/;
const RECORD_NAME = /^[^ ]+Z-[0-9a-f]{8}\.json$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const currentHash = async (path: string) => (isFile(path) ? hashFile(path) : null);

/** Copies to a name that must be free, and makes sure the copy is on the disk and is what we expect. */
async function checkedCopy(from: string, to: string, expected: string, problem: string): Promise<void> {
  await copyFile(from, to, constants.COPYFILE_EXCL);
  try {
    await chmod(to, 0o666); // a read-only mark is copied too, and would block the next steps
    const file = await open(to, "r+");
    await file.sync().finally(() => file.close());
    if ((await hashFile(to)) !== expected) throw new Refused(problem);
  } catch (error) {
    await rm(to, { force: true });
    throw error;
  }
}

export function fileHandlers(config: Config, folders: Pick<Folders, "root" | "jobs" | "backups">) {
  const rules = pathRules(config);
  mkdirSync(folders.backups, { recursive: true });

  const recordFile = (id: string) => join(folders.backups, `${id}.json`);
  const backupFile = (change: Change) => join(folders.backups, `${change.id} ${basename(change.original).slice(-150)}`);
  const tempFile = (change: Change) => join(dirname(change.original), `~wla-${change.id}.tmp`);

  // ---------- checks ----------
  function allowedTarget(path: unknown): string {
    if (typeof path !== "string") throw new Refused("No file was named.");
    const checked = rules.check(path);
    if ("refused" in checked) throw new Refused(`I cannot change that location: ${checked.refused}.`);
    // Normally secured already, but the data folder can be elsewhere during development
    if (isInside(checked.path, realPath(folders.root))) throw new Refused("I cannot change that location: secured.");
    return checked.path;
  }

  function jobFile(path: unknown, hash: unknown): string {
    if (typeof path !== "string" || typeof hash !== "string") throw new Refused("The new version was not named.");
    let real: string;
    try {
      real = realPath(path);
    } catch {
      throw new Refused("The new version cannot be opened.");
    }
    if (!isInside(real, realPath(folders.jobs)) || !isFile(real)) throw new Refused("The new version is not in the job folder.");
    return real;
  }

  // ---------- records ----------
  async function saveRecord(change: Change): Promise<void> {
    const temp = `${recordFile(change.id)}.tmp`;
    await writeFile(temp, JSON.stringify(change, null, 2), { flush: true });
    await rename(temp, recordFile(change.id));
  }

  /** Every recorded change, oldest first. */
  function changes(): Change[] {
    return readdirSync(folders.backups).filter((name) => RECORD_NAME.test(name)).sort().flatMap((name) => {
      try {
        return [JSON.parse(readFileSync(join(folders.backups, name), "utf8")) as Change];
      } catch {
        console.error(`Skipped the damaged backup record ${name}`);
        return [];
      }
    });
  }

  /** Finds out how far a change came before a crash, and removes the unused temporary copy it left. */
  async function finishInterrupted(): Promise<void> {
    for (const change of changes().filter(({ state }) => state === "started")) {
      if (!existsSync(dirname(change.original))) continue; // a drive that is not connected; look again later
      try {
        const swapped = !existsSync(tempFile(change)) && (await currentHash(change.original)) !== change.before;
        rmSync(tempFile(change), { force: true });
        await saveRecord({ ...change, state: swapped ? "done" : "failed" });
      } catch (error) {
        console.error(`Could not check an interrupted change yet: ${(error as NodeJS.ErrnoException).code}`);
      }
    }
  }

  // ---------- the swap ----------
  /**
   * Backs up `original`, then puts a copy of `source` in its place. The new content is written beside the original
   * and renamed over it, so a crash leaves the complete old file or the complete new one.
   * shortcut: permissions set on the file itself are not carried over, use ReplaceFile if such files appear
   */
  async function swap(p: { original: string; source: string; after: string; expected?: string; undoes?: string }): Promise<Change> {
    const changed = "The file changed in the meantime, so I replaced nothing.";
    const before = await currentHash(p.original);
    if (p.expected !== undefined && before !== p.expected) throw new Refused(changed);
    if (before !== null) {
      await access(p.original, constants.W_OK).catch(() => {
        throw new Refused("The file is marked read-only, so I left it as it is.");
      });
    }
    const id = `${new Date().toISOString().replaceAll(":", "-")}-${randomBytes(4).toString("hex")}`;
    const change: Change = { id, original: p.original, before, after: p.after, state: "started", undoes: p.undoes };
    if (before !== null) await checkedCopy(p.original, backupFile(change), before, changed);
    await saveRecord(change);
    try {
      await checkedCopy(p.source, tempFile(change), p.after, "The new version is not the one that was approved, so I replaced nothing.");
      for (let attempt = 1; ; attempt++) {
        // shortcut: a save in the instant between this check and the rename is lost, lock the file if that ever happens
        if ((await currentHash(p.original)) !== before) throw new Refused(changed);
        try {
          await rename(tempFile(change), p.original);
          break;
        } catch (error) {
          if (attempt === 5) throw error; // virus scanners hold new files for a moment
          await wait(200);
        }
      }
    } catch (error) {
      await rm(tempFile(change), { force: true });
      await saveRecord({ ...change, state: "failed" });
      throw error;
    }
    // If this fails, the swap still happened, and finishInterrupted corrects the record
    await saveRecord({ ...change, state: "done" }).catch((error) => console.error("Could not finish a backup record:", error.code));
    return change;
  }

  let last: Promise<unknown> = Promise.resolve();
  /** One change at a time. Every failure becomes a message, because nothing was changed when it happened. */
  function attempt<T extends { done: boolean; message: string }>(work: () => Promise<T>, failed: Omit<T, "done" | "message">): Promise<T> {
    const run = last.then(work).catch((error: NodeJS.ErrnoException) => {
      if (!(error instanceof Refused)) console.error(`A file change failed: ${error.code ?? error.stack}`);
      const message = error instanceof Refused ? error.message
        : ["EPERM", "EBUSY", "EACCES"].includes(error.code ?? "") ? "Nothing was changed: the file is open in another application or cannot be written."
        : `Nothing was changed: Windows reported ${error.code ?? "an unknown problem"}.`;
      return { ...failed, done: false, message } as T;
    });
    last = run;
    return run;
  }

  const handlers = {
    replace: (p) => attempt<Result<"replace">>(async () => {
      const original = allowedTarget(p.original);
      if (!isFile(original)) throw new Refused("The original file is no longer there.");
      if (typeof p.originalSha256 !== "string") throw new Refused("The original version was not named.");
      const source = jobFile(p.replica, p.replicaSha256);
      const change = await swap({ original, source, after: p.replicaSha256, expected: p.originalSha256 });
      return {
        done: true,
        message: `Replaced ${basename(original)}. The earlier version is kept for ${config.backupDays} days.`,
        backup: backupFile(change),
      };
    }, { backup: null }),

    saveNew: (p) => attempt<Result<"saveNew">>(async () => {
      const source = jobFile(p.source, p.sha256);
      const target = allowedTarget(p.target);
      const name = basename(target);
      if (isRunnableType(name)) throw new Refused(`I do not save ${name}, because this type of file can run code.`);
      if (/[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) throw new Refused("Windows does not allow that file name.");
      if (existsSync(target)) throw new Refused(`${name} already exists, so I saved nothing.`);
      mkdirSync(dirname(target), { recursive: true });
      // The finished copy gets its real name in one step, so a crash never leaves an incomplete file under that name
      const temp = join(dirname(target), `~wla-new-${sha256(target).slice(0, 16)}.tmp`);
      rmSync(temp, { force: true }); // from an earlier crash
      await checkedCopy(source, temp, p.sha256, "The file is not the one that was approved, so I saved nothing.");
      try {
        await link(temp, target).catch(async (error: NodeJS.ErrnoException) => { // fails if the name was taken meanwhile
          if (error.code === "EEXIST" || existsSync(target)) throw new Refused(`${name} already exists, so I saved nothing.`);
          await rename(temp, target); // a USB drive may not know links
        });
      } finally {
        await rm(temp, { force: true });
      }
      return { done: true, message: `Saved ${name}.`, path: target };
    }, { path: null }),

    undo: () => attempt<Result<"undo">>(async () => {
      await finishInterrupted();
      const done = changes().filter(({ state }) => state === "done");
      const change = done.findLast(({ id, undoes }) => !undoes && !done.some((other) => other.undoes === id));
      if (!change) throw new Refused("There is no replaced file to restore.");
      const original = allowedTarget(change.original);
      const name = basename(original);
      if (!isFile(backupFile(change))) throw new Refused(`The backup of ${name} is missing, so I changed nothing.`);
      const undone = await swap({ original, source: backupFile(change), after: change.before!, undoes: change.id });
      const kept = undone.before !== null && undone.before !== change.after
        ? ` It had changed since I replaced it, so I kept that version in the backups folder as "${basename(backupFile(undone))}".`
        : "";
      return { done: true, message: `Restored the earlier version of ${name}.${kept}` };
    }, {}),
  } satisfies Pick<AsyncDesktop, "replace" | "saveNew" | "undo">;

  /** The only place that deletes anything: files in the backups folder with one of our own names, once they are too old. */
  function deleteOldBackups(now = Date.now()): void {
    for (const name of readdirSync(folders.backups)) {
      const [, day, hour, minute, second] = BACKUP_NAME.exec(name) ?? [];
      if (day && now - Date.parse(`${day}${hour}:${minute}:${second}`) > config.backupDays * DAY_MS) rmSync(join(folders.backups, name), { force: true });
    }
  }

  return { handlers, finishInterrupted, deleteOldBackups };
}
