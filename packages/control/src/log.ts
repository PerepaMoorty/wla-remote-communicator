import type { DatabaseSync } from "node:sqlite";
import { canonicalJson, removeSecrets, sha256 } from "@wla/shared";
import { transaction } from "./database.ts";

export type LogEvent = "request" | "intent" | "approval" | "result" | "blocked" | "error" | "stop";
export type LogEntry = { requestId?: string | null; event: LogEvent; tool?: string; target?: string; detail?: unknown };
type Row = { seq: number; at: string; request_id: string | null; event: LogEvent; tool: string | null; target: string | null; detail: string | null; prev_hash: string; hash: string };

const START = "0".repeat(64);
const rowHash = ({ hash: _, ...row }: Row) => sha256(canonicalJson(row));

/** The action log. Each row holds the hash of the row before it, so a changed or deleted row is noticed. */
export class AuditLog {
  #db: DatabaseSync;
  #now: () => Date;

  constructor(db: DatabaseSync, now: () => Date = () => new Date()) {
    this.#db = db;
    this.#now = now;
  }

  write({ requestId = null, event, tool, target, detail }: LogEntry): void {
    const clean = (value: string | undefined) => (value === undefined ? null : removeSecrets(value).text.slice(0, 4_000));
    transaction(this.#db, () => {
      const last = this.#db.prepare("SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1").get() as Pick<Row, "hash"> | undefined;
      const row: Row = {
        seq: this.#highest() + 1, // never reuses a number, so deleted rows always leave a gap
        at: this.#now().toISOString(),
        request_id: requestId,
        event,
        tool: tool ?? null,
        target: clean(target),
        detail: detail === undefined ? null : clean(JSON.stringify(detail)),
        prev_hash: last?.hash ?? START,
        hash: "",
      };
      row.hash = rowHash(row);
      this.#db.prepare(
        "INSERT INTO audit_log (seq, at, request_id, event, tool, target, detail, prev_hash, hash) VALUES (:seq, :at, :request_id, :event, :tool, :target, :detail, :prev_hash, :hash)",
      ).run(row);
    });
  }

  /** Returns a description of the first problem, or null when the whole log is intact. */
  verify(): string | null {
    let previous = START;
    let expected = 1;
    for (const item of this.#db.prepare("SELECT * FROM audit_log ORDER BY seq").iterate()) {
      const row = { ...item } as Row;
      if (row.seq !== expected) return `log row ${expected} is missing`;
      if (row.prev_hash !== previous || rowHash(row) !== row.hash) return `log row ${row.seq} was changed`;
      previous = row.hash;
      expected++;
    }
    return this.#highest() >= expected ? `log row ${expected} is missing` : null;
  }

  /** The highest row number SQLite ever gave out, even if that row was deleted since. */
  #highest(): number {
    const row = this.#db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_log'").get() as { seq: number } | undefined;
    return row?.seq ?? 0;
  }

  /** A plain summary of what happened between two moments (AR-02). */
  report(from: Date, to: Date): string {
    const range = [from.toISOString(), to.toISOString()] as const;
    const requests = this.#db.prepare(
      `SELECT DISTINCT r.id, r.text, r.state, r.route, r.sent_at FROM requests r JOIN audit_log l ON l.request_id = r.id
       WHERE l.at >= ? AND l.at < ? ORDER BY r.sent_at`).all(...range) as { id: string; text: string; state: string; route: string | null; sent_at: string }[];
    const events = this.#db.prepare("SELECT * FROM audit_log WHERE at >= ? AND at < ? ORDER BY seq").all(...range) as unknown as Row[];
    const damage = this.verify();
    const warning = damage ? `Warning: ${damage}, so this report may be incomplete.\n` : "";
    if (!events.length) return `${warning}Nothing is in the log for ${span(from, to)}.`;

    const lines = requests.slice(-MAX_REQUESTS).map((request) => {
      const own = events.filter((event) => event.request_id === request.id);
      const intents = own.filter((event) => event.event === "intent");
      const byControl = (event: Row) => /"by":"control"/.test(event.detail ?? "");
      const count = (steps: string[]) => [...new Set(steps)].map((step) => { const n = steps.filter((s) => s === step).length; return n > 1 ? `${step} x${n}` : step; }).join(", ");
      const steps = count(intents.filter((event) => !byControl(event)).map((event) => event.tool!));
      const carriedOut = count(intents.filter(byControl).map((event) => event.tool!.replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)));
      const blocked = own.filter((event) => event.event === "blocked");
      return `${showTime(request.sent_at)} "${shorten(request.text, 80)}": ${request.state}` +
        (steps ? `\n   Steps: ${steps}` : "") + (carriedOut ? `\n   Carried out: ${carriedOut}` : "") +
        blocked.map((event) => `\n   Blocked: ${event.tool ?? "action"}${reason(event)}`).join("");
    });
    const elsewhere = events.filter((event) => !event.request_id && ["blocked", "error", "stop"].includes(event.event));
    const hidden = requests.length - lines.length;
    return `${warning}${span(from, to)}: ${requests.length} request${requests.length === 1 ? "" : "s"}, ` +
      `${events.filter((event) => event.event === "blocked").length} blocked.\n` +
      (hidden > 0 ? `(The latest ${lines.length} are shown.)\n` : "") + lines.join("\n") +
      elsewhere.slice(-5).map((event) => `\n${showTime(event.at)} ${event.event}: ${event.tool ?? ""}${reason(event)}`).join("");
  }
}

const MAX_REQUESTS = 25;

function reason(event: Row): string {
  try {
    const detail = JSON.parse(event.detail ?? "{}") as { reason?: string };
    return detail.reason ? ` (${detail.reason})` : "";
  } catch {
    return "";
  }
}

/** Text from the agent for an approval, on one line, so that it cannot look like a part of the approval itself. */
export const oneLine = (text: string) => text.replace(/[\p{C}\s]+/gu, " ").trim();

export const shorten = (text: string, length: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > length ? line.slice(0, length - 1) + "…" : line;
};

const IST = { timeZone: "Asia/Kolkata" } as const;
export const showTime = (when: string | Date) =>
  new Date(when).toLocaleString("en-GB", { ...IST, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const showDay = (when: Date) => when.toLocaleDateString("en-GB", { ...IST, day: "numeric", month: "short", year: "numeric" });

function span(from: Date, to: Date): string {
  const [first, last] = [showDay(from), showDay(new Date(to.getTime() - 1))];
  return first === last ? first : `${first} to ${last}`;
}

const DAY = 86_400_000;
const IST_OFFSET = 5.5 * 3_600_000;

/** Turns "today", "yesterday", "this week" or "last 3 days" into a period of whole days in India. Null if unclear. */
export function readPeriod(text: string, now: Date): { from: Date; to: Date } | null {
  const today = Math.floor((now.getTime() + IST_OFFSET) / DAY) * DAY - IST_OFFSET;
  const days = (start: number, count: number) => ({ from: new Date(start), to: new Date(start + count * DAY) });
  const words = text.toLowerCase().trim().replace(/[?.!]+$/, "");
  if (words === "" || words === "today") return days(today, 1);
  if (words === "yesterday") return days(today - DAY, 1);
  const weekday = (Math.floor((today + IST_OFFSET) / DAY) + 3) % 7; // 0 is Monday
  if (words === "this week") return days(today - weekday * DAY, weekday + 1);
  if (words === "last week") return days(today - (weekday + 7) * DAY, 7);
  const last = /^(?:in )?(?:the )?(?:last|past) (\d{1,3}) days?$/.exec(words);
  if (last && Number(last[1]) > 0) return days(today - (Number(last[1]) - 1) * DAY, Number(last[1]));
  return null;
}
