import type { DatabaseSync } from "node:sqlite";

// Short notes on how I write one kind of email, so later drafts need not read old mail again (design section 5.8)

function open(db: DatabaseSync, account: string, kind: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS email_patterns (
    account   TEXT NOT NULL,
    kind      TEXT NOT NULL,
    uses      INTEGER NOT NULL DEFAULT 0,  -- drafts made of this kind
    notes     TEXT,                        -- empty until the pattern is saved
    saved_at  TEXT,
    PRIMARY KEY (account, kind)
  )`);
  // Claude words the kind, so capitals and spacing vary
  return [account.toLowerCase(), kind.trim().replace(/\s+/g, " ").toLowerCase()] as const;
}

/** The saved notes, or null. They stop being fresh after three months and should then be rebuilt from recent mail. */
export function getPattern(db: DatabaseSync, account: string, kind: string): { notes: string; fresh: boolean; uses: number } | null {
  const key = open(db, account, kind);
  const row = db.prepare("SELECT notes, saved_at, uses FROM email_patterns WHERE account = ? AND kind = ? AND notes IS NOT NULL").get(...key);
  if (!row) return null;
  const limit = new Date();
  limit.setMonth(limit.getMonth() - 3);
  return { notes: String(row.notes), fresh: new Date(String(row.saved_at)) > limit, uses: Number(row.uses) };
}

export function savePattern(db: DatabaseSync, account: string, kind: string, notes: string): void {
  const key = open(db, account, kind);
  db.prepare(`INSERT INTO email_patterns (account, kind, notes, saved_at) VALUES (?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET notes = excluded.notes, saved_at = excluded.saved_at`).run(...key, notes, new Date().toISOString());
}

/** Counts one more draft of this kind and returns the total. The pattern is saved after the second. */
export function countUse(db: DatabaseSync, account: string, kind: string): number {
  const key = open(db, account, kind);
  const row = db.prepare(`INSERT INTO email_patterns (account, kind, uses) VALUES (?, ?, 1)
    ON CONFLICT DO UPDATE SET uses = uses + 1 RETURNING uses`).get(...key);
  return Number(row!.uses);
}

/** The kinds with a saved pattern, because Claude may word the same kind differently next time. */
export function patternKinds(db: DatabaseSync, account: string): string[] {
  const [name] = open(db, account, "");
  return db.prepare("SELECT kind FROM email_patterns WHERE account = ? AND notes IS NOT NULL ORDER BY uses DESC LIMIT 20").all(name).map((row) => String(row.kind));
}
