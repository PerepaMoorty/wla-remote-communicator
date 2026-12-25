import type { DownloadableMessage } from "baileys";
import type { Incoming } from "@wla/shared";
import type { Store } from "./store.ts";

/** An accepted message. `voice` says where WhatsApp keeps the sound of a voice note and how to decrypt it. */
export type Entry = { message: Incoming; voice?: DownloadableMessage };

const KEEP_IDS = 5_000; // how many delivered IDs are remembered, to notice a message that arrives twice

/** Accepted messages wait here, in order, until control has saved them. */
export function openSpool({ db, name, seal, unseal }: Store) {
  db.prepare("DELETE FROM spool WHERE value IS NULL AND seq <= (SELECT MAX(seq) FROM spool) - ?").run(KEEP_IDS);
  const insert = db.prepare("INSERT INTO spool (name, value) VALUES (?, ?) ON CONFLICT (name) DO NOTHING");
  const first = db.prepare("SELECT seq, value FROM spool WHERE value IS NOT NULL ORDER BY seq LIMIT 1");
  const empty = db.prepare("UPDATE spool SET value = NULL WHERE seq = ?");

  return {
    /** `id` is the WhatsApp ID of the message that arrived, which for an edit is not the ID of the edited message. */
    add: (id: string, entry: Entry) => void insert.run(name(id), seal(entry)),
    next(): { seq: number; entry: Entry } | null {
      const row = first.get() as { seq: number; value: Uint8Array } | undefined;
      return row ? { seq: row.seq, entry: unseal(row.value) } : null;
    },
    delivered: (seq: number) => void empty.run(seq),
  };
}

export type Spool = ReturnType<typeof openSpool>;
