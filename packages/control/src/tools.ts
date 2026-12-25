import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { hashFolder, ShownError, type ToolManifest, type ToolSummary } from "@wla/shared";
import { z } from "zod";
import { transaction } from "./database.ts";

const input = z.strictObject({
  type: z.enum(["string", "number", "boolean", "file", "file[]"]),
  description: z.string().max(300).optional(),
  enum: z.array(z.string()).max(30).optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  accept: z.array(z.string().regex(/^\.\w+$/)).optional(),
  min: z.number().int().min(0).optional(),
  optional: z.boolean().optional(),
});
export const manifestSchema = z.strictObject({
  name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "use lower-case words joined by hyphens").max(50),
  version: z.number().int().positive().optional(), // the registry decides the version
  description: z.string().min(5).max(300),
  examples: z.array(z.string().max(200)).min(1).max(8),
  inputs: z.record(z.string().regex(/^[a-zA-Z]\w*$/), input),
  output: z.strictObject({ type: z.enum(["file", "files", "text"]), extension: z.string().regex(/^\.\w+$/).optional() }),
  internet: z.boolean(),
  builtFor: z.string().max(500),
});

type ToolRow = { name: string; version: number; description: string; files_hash: string; status: "active" | "replaced" | "broken" | "disabled"; approved_at: string; runs: number; failures: number; last_run_at: string | null };

export function readManifest(folder: string): ToolManifest {
  const parsed = manifestSchema.safeParse(JSON.parse(readFileSync(join(folder, "tool.json"), "utf8")));
  if (!parsed.success) throw new ShownError(`The tool description is not valid: ${z.prettifyError(parsed.error)}`);
  return parsed.data as ToolManifest;
}

const COMMON = new Set("a an the to of in into for from and or with my me it this that these those is are be on by as please can you file files".split(" "));
const words = (text: string) =>
  (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => !COMMON.has(word)).map((word) => word.replace(/(?:ing|es|s|ed)$/, "") || word);

/** Saved tools: what exists, which version is approved, and how well it works. The files live in <data>/tools/<name>/<version>. */
export class ToolRegistry {
  #db: DatabaseSync;
  #folder: string;
  #now: () => Date;

  constructor(db: DatabaseSync, folder: string, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#folder = folder;
    this.#now = now;
    mkdirSync(folder, { recursive: true });
    rmSync(join(folder, ".new"), { recursive: true, force: true }); // left over from an approval that never finished
  }

  /** Adds the hand-checked starter tools that are not there yet. */
  async addStarterTools(source: string): Promise<void> {
    if (!existsSync(source)) return;
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory() || !existsSync(join(source, entry.name, "tool.json"))) continue;
      const manifest = readManifest(join(source, entry.name));
      if (this.#db.prepare("SELECT 1 FROM tools WHERE name = ?").get(manifest.name)) continue;
      const staged = await this.stage(join(source, entry.name));
      this.approve(staged);
    }
  }

  folder(name: string, version: number): string {
    return join(this.#folder, name, String(version));
  }

  /** The version in use: the newest that is not replaced. */
  current(name: string): ToolRow | null {
    return (this.#db.prepare("SELECT * FROM tools WHERE name = ? AND status <> 'replaced' ORDER BY version DESC LIMIT 1").get(name) as ToolRow | undefined) ?? null;
  }

  usable(name: string): ToolRow {
    const tool = this.current(name);
    if (!tool) throw new ShownError(`There is no saved tool called ${name}.`);
    if (tool.status === "disabled") throw new ShownError(`The tool ${name} is disabled. "restore tool ${name}" turns it back on.`);
    return tool;
  }

  list(): ToolRow[] {
    return this.#db.prepare("SELECT * FROM tools WHERE status <> 'replaced' ORDER BY name").all() as unknown as ToolRow[];
  }

  summary(tool: ToolRow): ToolSummary {
    const { name, description, examples, inputs, internet } = readManifest(this.folder(tool.name, tool.version));
    return { name, version: tool.version, description, examples: examples.slice(0, 3), inputs, internet };
  }

  /** The best matches for some words, found on the laptop without using Claude. */
  find(query: string, limit = 5): ToolSummary[] {
    const wanted = new Set(words(query));
    return this.list()
      .filter((tool) => tool.status !== "disabled")
      .map((tool) => this.summary(tool))
      .map((tool) => {
        const strong = new Set(words(`${tool.name} ${tool.description}`));
        const weak = new Set(words(tool.examples.join(" ")));
        let score = 0;
        for (const word of wanted) score += strong.has(word) ? 2 : weak.has(word) ? 1 : 0;
        return { tool, score };
      })
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
      .slice(0, limit)
      .map(({ tool }) => tool);
  }

  /** Copies a candidate to a place the agent cannot write to, so that what I approve is what gets saved. */
  async stage(source: string): Promise<{ manifest: ToolManifest; folder: string; hash: string; version: number }> {
    const manifest = readManifest(source);
    if (!existsSync(join(source, "main.py"))) throw new ShownError("The tool has no main.py.");
    const folder = join(this.#folder, ".new", `${manifest.name}-${crypto.randomUUID()}`);
    cpSync(source, folder, { recursive: true, filter: (path) => !path.includes("__pycache__") });
    const last = this.#db.prepare("SELECT max(version) AS version FROM tools WHERE name = ?").get(manifest.name) as { version: number | null };
    return { manifest, folder, hash: await hashFolder(folder), version: (last.version ?? 0) + 1 };
  }

  discard(staged: { folder: string }): void {
    rmSync(staged.folder, { recursive: true, force: true });
  }

  approve(staged: Awaited<ReturnType<ToolRegistry["stage"]>>): void {
    const target = this.folder(staged.manifest.name, staged.version);
    mkdirSync(join(target, ".."), { recursive: true });
    if (existsSync(target)) rmSync(target, { recursive: true }); // files without a database row: a crash before the insert below
    renameSync(staged.folder, target);
    transaction(this.#db, () => {
      this.#db.prepare("UPDATE tools SET status = 'replaced' WHERE name = ? AND status <> 'replaced'").run(staged.manifest.name);
      this.#db.prepare("INSERT INTO tools (name, version, description, files_hash, status, approved_at) VALUES (?, ?, ?, ?, 'active', ?)")
        .run(staged.manifest.name, staged.version, staged.manifest.description, staged.hash, this.#now().toISOString());
    });
  }

  /** "Broken" means the last run failed. The tool stays available until a corrected version is approved. */
  recordRun(name: string, version: number, ok: boolean): void {
    this.#db.prepare(
      "UPDATE tools SET runs = runs + 1, failures = failures + ?, last_run_at = ?, status = CASE WHEN status IN ('active','broken') THEN ? ELSE status END WHERE name = ? AND version = ?",
    ).run(ok ? 0 : 1, this.#now().toISOString(), ok ? "active" : "broken", name, version);
  }

  setEnabled(name: string, enabled: boolean): string {
    const tool = this.current(name);
    if (!tool) return `There is no saved tool called ${name}.`;
    this.#db.prepare("UPDATE tools SET status = ? WHERE name = ? AND version = ?").run(enabled ? "active" : "disabled", name, tool.version);
    return enabled ? `${name} is available again.` : `${name} is disabled. "restore tool ${name}" turns it back on.`;
  }

  /** Goes back to the version before the current one. */
  previousVersion(name: string): string {
    const tool = this.current(name);
    const older = this.#db.prepare("SELECT version FROM tools WHERE name = ? AND status = 'replaced' AND version < ? ORDER BY version DESC LIMIT 1").get(name, tool?.version ?? 0) as { version: number } | undefined;
    if (!tool || !older) return `${name} has no earlier version.`;
    transaction(this.#db, () => {
      this.#db.prepare("UPDATE tools SET status = 'replaced' WHERE name = ? AND version = ?").run(name, tool.version);
      this.#db.prepare("UPDATE tools SET status = 'active' WHERE name = ? AND version = ?").run(name, older.version);
    });
    return `${name} is back to version ${older.version}.`;
  }

  /** Tools not used for six months, each mentioned once (section 6.4). */
  unused(): string[] {
    const limit = new Date(this.#now().getTime() - 182 * 86_400_000).toISOString();
    return (this.#db.prepare("SELECT name FROM tools WHERE status = 'active' AND coalesce(last_run_at, approved_at) < ? AND name NOT IN (SELECT substr(key, 13) FROM notes WHERE key LIKE 'unused-tool:%') ORDER BY name").all(limit) as { name: string }[])
      .map(({ name }) => {
        this.#db.prepare("INSERT OR REPLACE INTO notes (key, value) VALUES (?, ?)").run(`unused-tool:${name}`, this.#now().toISOString());
        return name;
      });
  }
}
