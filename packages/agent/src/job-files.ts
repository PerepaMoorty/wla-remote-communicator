import { copyFileSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { hashFile, ShownError, type AgentCalls, type FileRef, type JobOutput, type ToolManifest } from "@wla/shared";
import type { FileIndex } from "./indexer.ts";
import { Refused } from "./session.ts";

/** Lets `control.method(params)` call control over the pipe. */
export type Control = { [K in keyof AgentCalls]: (...p: Parameters<AgentCalls[K]>) => Promise<ReturnType<AgentCalls[K]>> };

export type InputValues = Record<string, string | number | boolean>;
export type InputFiles = Record<string, string[]>; // input name -> file IDs

/** The files one request works with. Claude only ever sees IDs: numbers from the index, "r1", "r2" for results. */
export class JobFiles {
  readonly folder: string;
  #index: FileIndex;
  #results = new Map<string, FileRef>();
  #originals = new Map<string, string>(); // real path -> hash of the version that was copied
  #jobs = 0;

  constructor(jobsFolder: string, requestId: string, index: FileIndex) {
    if (!/^[\w.-]+$/.test(requestId) || /^\.+$/.test(requestId)) throw new Error("Unusable request ID");
    this.folder = join(jobsFolder, requestId);
    this.#index = index;
  }

  /** The real path of an ID. The index checks again that the file exists and is not secured. */
  get(id: string): FileRef & { original: boolean } {
    const result = this.#results.get(id);
    if (result) return { ...result, original: false };
    const file = /^\d{1,15}$/.test(id) ? this.#index.file(Number(id)) : null;
    if (!file) throw new Refused(`There is no file with the ID ${id}. Use search_files to find files.`);
    return { path: file.path, name: basename(file.path), original: true };
  }

  addResults(outputs: JobOutput[]): { id: string; line: string }[] {
    return outputs.map((output) => {
      const id = `r${this.#results.size + 1}`;
      this.#results.set(id, { path: output.path, name: basename(output.name) });
      return { id, line: `${id} = ${output.name} (${Math.max(1, Math.round(output.size / 1024))} KB)` };
    });
  }

  newJob(): string {
    const folder = join(this.folder, String(++this.#jobs));
    mkdirSync(folder, { recursive: true });
    return folder;
  }

  /** Puts fresh copies of the files into <job>/in and writes input.json. Returns the names of the copies per input. */
  async fill(job: string, inputs: InputValues, files: InputFiles): Promise<Record<string, string[]>> {
    rmSync(join(job, "in"), { recursive: true, force: true });
    rmSync(join(job, "out"), { recursive: true, force: true });
    mkdirSync(join(job, "in"), { recursive: true });
    mkdirSync(join(job, "out"));
    const copies = new Map<string, string>();
    const used = new Set<string>();
    const listed: Record<string, string[]> = {};
    for (const [input, ids] of Object.entries(files)) {
      listed[input] = [];
      for (const id of ids) {
        if (!copies.has(id)) copies.set(id, await this.#copy(id, job, used));
        listed[input].push(`in/${copies.get(id)}`);
      }
    }
    writeFileSync(join(job, "input.json"), JSON.stringify({ inputs, files: listed }));
    return listed;
  }

  async #copy(id: string, job: string, used: Set<string>): Promise<string> {
    const file = this.get(id);
    const type = extname(file.name);
    let name = file.name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${file.name.slice(0, file.name.length - type.length)} (${n})${type}`;
    used.add(name.toLowerCase());
    const copy = join(job, "in", name);
    try {
      copyFileSync(file.path, copy);
    } catch {
      throw new ShownError(`${file.name} cannot be read right now. It may be open in another program`);
    }
    const { atime, mtime } = statSync(file.path);
    utimesSync(copy, atime, mtime); // some tools work in date order
    if (file.original && !this.#originals.has(file.path)) this.#originals.set(file.path, await hashFile(copy));
    return name;
  }

  /** The hash of the original as it was when it was copied, so a later change by me is noticed before replacing. */
  async originalHash(path: string): Promise<string> {
    return this.#originals.get(path) ?? hashFile(path);
  }
}

/** Checks the inputs for a saved tool against what the tool declares, and adds default values. */
export function checkInputs(declared: ToolManifest["inputs"], inputs: InputValues, files: InputFiles, nameOf: (id: string) => string): InputValues {
  const values: InputValues = {};
  for (const name of [...Object.keys(inputs), ...Object.keys(files)]) if (!declared[name]) throw new Refused(`The tool has no input called ${name}`);
  for (const [name, rule] of Object.entries(declared)) {
    if (rule.type === "file" || rule.type === "file[]") {
      const ids = files[name] ?? [];
      if (!ids.length && !rule.optional) throw new Refused(`The tool needs a file for ${name}`);
      if (rule.type === "file" && ids.length > 1) throw new Refused(`${name} takes one file`);
      if (ids.length && rule.min && ids.length < rule.min) throw new Refused(`${name} needs at least ${rule.min} files`);
      const wrong = rule.accept && ids.map(nameOf).find((file) => !rule.accept!.includes(extname(file).toLowerCase()));
      if (wrong) throw new Refused(`${name} accepts ${rule.accept!.join(", ")}, not ${wrong}`);
      continue;
    }
    const value = inputs[name] ?? rule.default;
    if (value === undefined) {
      if (rule.optional) continue;
      throw new Refused(`The tool needs a value for ${name}`);
    }
    if (typeof value !== rule.type) throw new Refused(`${name} must be a ${rule.type}`);
    if (rule.enum && !rule.enum.includes(String(value))) throw new Refused(`${name} must be one of: ${rule.enum.join(", ")}`);
    values[name] = value;
  }
  return values;
}
