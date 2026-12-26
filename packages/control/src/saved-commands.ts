import type { DatabaseSync } from "node:sqlite";
import { ShownError, type SavedCommand, type Vault } from "@wla/shared";
import { readCommand } from "./commands.ts";

type Row = { name: string; body: Uint8Array; disabled: number };
const MAX_CODE = 1_800; // the whole script must fit in one approval message
const RESERVED = new Set(["on", "run", "start", "yes", "no"]);

const asName = (text: string) => text.toLowerCase().replace(/[.!?\s]+$/, "").trim().replace(/\s+/g, "-");

/**
 * The commands I approved with a code. Each is sealed with control's key, so one that was changed in the database
 * does not open and does not run.
 */
export class SavedCommands {
  #db: DatabaseSync;
  #vault: Vault;
  #now: () => Date;

  constructor(db: DatabaseSync, vault: Vault, now: () => Date) {
    this.#db = db;
    this.#vault = vault;
    this.#now = now;
  }

  /** What is wrong with a proposed command, or null. I must be able to read all of it, exactly as it will run. */
  problem({ name, description, code }: SavedCommand): string | null {
    if (!/^[a-z]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 30) return "The name must be lower-case words joined by hyphens, at most 30 characters";
    if (/-(?:on|off)$/.test(name)) return 'The name must not end in "on" or "off", because those words switch commands on and off. Choose another ending, such as "dark" for a display that is off';
    if (RESERVED.has(name) || readCommand(name) || readCommand(name.replaceAll("-", " "))) return "That name already means something else";
    if (!/^[\x20-\x7e]{5,200}$/.test(description)) return "The description must be one line of 5 to 200 plain characters";
    if (!/^[\x20-\x7e\n]+$/.test(code) || code.includes("```")) return "The script may use only plain ASCII characters, without tabs or ```";
    if (code.length > MAX_CODE || code.split("\n").some((line) => line.length > 120)) return `The script must have at most ${MAX_CODE} characters, and 120 in a line`;
    return null;
  }

  get(name: string): (SavedCommand & { disabled: boolean }) | null {
    const row = this.#db.prepare("SELECT * FROM saved_commands WHERE name = ?").get(name) as Row | undefined;
    if (!row) return null;
    try {
      const command = JSON.parse(this.#vault.decrypt(row.body).toString("utf8")) as SavedCommand;
      if (command.name === name) return { ...command, disabled: row.disabled === 1 };
    } catch {} // changed or damaged
    throw new ShownError(`The command ${name} was not used, because it is not the version you approved. Remove it and add it again.`);
  }

  exists = (name: string) => !!this.#db.prepare("SELECT 1 FROM saved_commands WHERE name = ?").get(name);

  list(): { name: string; description: string; lasting: boolean; disabled: boolean }[] {
    return (this.#db.prepare("SELECT name FROM saved_commands ORDER BY name").all() as { name: string }[]).map(({ name }) => {
      try {
        const { description, lasting, disabled } = this.get(name)!;
        return { name, description, lasting, disabled };
      } catch {
        return { name, description: "Damaged, does not run.", lasting: false, disabled: true };
      }
    });
  }

  save(command: SavedCommand): void {
    this.#db.prepare("INSERT OR REPLACE INTO saved_commands (name, body, disabled, approved_at) VALUES (?, ?, 0, ?)")
      .run(command.name, this.#vault.encrypt(JSON.stringify(command)), this.#now().toISOString());
  }
  remove = (name: string) => void this.#db.prepare("DELETE FROM saved_commands WHERE name = ?").run(name);
  setEnabled = (name: string, enabled: boolean) => void this.#db.prepare("UPDATE saved_commands SET disabled = ? WHERE name = ?").run(enabled ? 0 : 1, name);

  /** Recognises "keep awake", "run keep-awake", "keep awake on" and "keep awake off" if there is such a command. */
  read(text: string): { name: "run"; command: string } | { name: "off" } | null {
    const words = asName(text);
    if (this.exists(words)) return { name: "run", command: words };
    const off = /^(?:turn|switch)-off-(.+)$/.exec(words) ?? /^(.+)-off$/.exec(words);
    if (off && this.exists(off[1]!)) return { name: "off" };
    const on = /^(?:run|start|turn-on|switch-on)-(.+)$/.exec(words) ?? /^(.+)-on$/.exec(words);
    return on && this.exists(on[1]!) ? { name: "run", command: on[1]! } : null;
  }
}
