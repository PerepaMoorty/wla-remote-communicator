import { createHmac, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BufferJSON } from "baileys";
import { openVault } from "@wla/shared";

/**
 * The bridge's database file. SQLite survives a crash in the middle of a write.
 * Values are encrypted and record names are scrambled, because WhatsApp puts phone numbers in the names.
 */
export function openStore(folder: string) {
  const vault = openVault(folder);
  const db = new DatabaseSync(join(folder, "bridge.db"), { timeout: 1_000 });
  db.exec(`
    PRAGMA locking_mode = EXCLUSIVE; -- the pairing command and the bridge must not run at the same time
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS name_key (value BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS session (name TEXT PRIMARY KEY, value BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS spool (seq INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, value BLOB);
  `);
  const saved = db.prepare("SELECT value FROM name_key").get() as { value: Uint8Array } | undefined;
  const nameKey = saved ? vault.decrypt(saved.value) : randomBytes(32);
  if (!saved) db.prepare("INSERT INTO name_key (value) VALUES (?)").run(vault.encrypt(nameKey));

  return {
    db,
    name: (plain: string) => createHmac("sha256", nameKey).update(plain).digest("hex"),
    // BufferJSON keeps binary keys intact in JSON
    seal: (value: unknown) => vault.encrypt(JSON.stringify(value, BufferJSON.replacer)),
    unseal: (value: Uint8Array): any => JSON.parse(vault.decrypt(value).toString("utf8"), BufferJSON.reviver),
  };
}

export type Store = ReturnType<typeof openStore>;
