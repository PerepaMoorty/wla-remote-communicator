import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AGENT_ID_PREFIX, removeSecrets, REPLY_PREFIX, type Outgoing } from "@wla/shared";

const MAX_TEXT = 3_500; // longer replies are split, so WhatsApp does not hide the end behind "read more"

/** Messages to me. Each is saved before it is sent and sent again after a reconnect, always under the same ID. */
export class Messages {
  #db: DatabaseSync;
  #send: (message: Outgoing) => Promise<void> | null; // null while WhatsApp is not connected
  #now: () => Date;
  #sending = false;

  constructor(db: DatabaseSync, send: (message: Outgoing) => Promise<void> | null, now: () => Date) {
    this.#db = db;
    this.#send = send;
    this.#now = now;
  }

  /** Queues a message and returns its ID. For a long text this is the ID of the last part, which is the one I reply to. */
  add(requestId: string | null, text: string, extra: Pick<Outgoing, "file" | "quote"> = {}): string {
    const clean = removeSecrets(text.trim()).text;
    const parts = extra.file ? [clean] : split(clean);
    let id = "";
    parts.forEach((part, index) => {
      id = AGENT_ID_PREFIX + randomBytes(6).toString("hex").toUpperCase();
      const message: Outgoing = {
        id,
        text: `${REPLY_PREFIX} ${part}`.trim(),
        ...(extra.file ? { file: extra.file } : {}),
        ...(extra.quote && index === 0 ? { quote: extra.quote } : {}),
      };
      this.#db.prepare("INSERT INTO outgoing (id, request_id, message) VALUES (?, ?, ?)").run(id, requestId, JSON.stringify(message));
    });
    void this.flush();
    return id;
  }

  /** The request that one of my replies belongs to. */
  requestOf(messageId: string): { requestId: string | null } | null {
    const row = this.#db.prepare("SELECT request_id FROM outgoing WHERE id = ?").get(messageId) as { request_id: string | null } | undefined;
    return row ? { requestId: row.request_id } : null;
  }

  /** Deletes a sent file's folder in the outbox, unless the same file is still to be sent, such as its preview. */
  #removeCopy(path: string): void {
    const waiting = this.#db.prepare("SELECT message FROM outgoing WHERE sent_at IS NULL").all() as { message: string }[];
    if (waiting.some(({ message }) => (JSON.parse(message) as Outgoing).file?.path === path)) return;
    try {
      rmSync(dirname(path), { recursive: true, force: true });
    } catch {
      // still open in the virus scanner; the hourly clean-up removes it
    }
  }

  wasSent(id: string): boolean {
    return !!this.#db.prepare("SELECT 1 FROM outgoing WHERE id = ? AND sent_at IS NOT NULL").get(id);
  }

  fileWasSent(requestId: string, sha256: string): boolean {
    const rows = this.#db.prepare("SELECT message FROM outgoing WHERE request_id = ?").all(requestId) as { message: string }[];
    return rows.some(({ message }) => (JSON.parse(message) as Outgoing).file?.sha256 === sha256);
  }

  async flush(): Promise<void> {
    if (this.#sending) return;
    this.#sending = true;
    try {
      for (;;) {
        const row = this.#db.prepare("SELECT seq, message FROM outgoing WHERE sent_at IS NULL ORDER BY seq LIMIT 1").get() as { seq: number; message: string } | undefined;
        if (!row) return;
        const message = JSON.parse(row.message) as Outgoing;
        const sending = this.#send(message);
        if (!sending) return;
        try {
          await sending;
        } catch (error) {
          const reason = (error as Error).message;
          // A lost connection is tried again later. Anything else would fail every time and block every later message.
          // Only the start counts, because the rest can hold a file name such as "Closed accounts.pdf".
          if (/^(?:the )?(?:connection|whatsapp is not connected)/i.test(reason)) return;
          if (!message.file) {
            console.log(`A message was given up: ${reason}`);
            this.#db.prepare("UPDATE outgoing SET sent_at = 'given up' WHERE seq = ?").run(row.seq);
            continue;
          }
          this.#db.prepare("UPDATE outgoing SET message = ? WHERE seq = ?")
            .run(JSON.stringify({ id: message.id, text: `${REPLY_PREFIX} ${message.file.name} could not be sent: ${reason}` } satisfies Outgoing), row.seq);
          continue;
        }
        this.#db.prepare("UPDATE outgoing SET sent_at = ? WHERE seq = ?").run(this.#now().toISOString(), row.seq);
        if (message.file) this.#removeCopy(message.file.path);
      }
    } finally {
      this.#sending = false;
    }
  }
}

function split(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_TEXT) {
    const line = rest.lastIndexOf("\n", MAX_TEXT);
    const space = rest.lastIndexOf(" ", MAX_TEXT);
    const cut = line > MAX_TEXT / 2 ? line : space > MAX_TEXT / 2 ? space : MAX_TEXT;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  return [...parts, rest];
}
