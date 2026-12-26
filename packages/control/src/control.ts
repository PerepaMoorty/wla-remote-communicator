import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  afterKeyword, canonicalJson, readMarker, realPath, removeSecrets, sha256, ShownError,
  type AgentHandlers, type Answer, type BridgeHandlers, type CommandEnd, type Config, type DesktopHandlers, type Folders, type Incoming,
  type Route, type RunnerHandlers, type RunResult, type Vault,
} from "@wla/shared";
import { setTimeout as delay } from "node:timers/promises";
import { ApprovalCodes } from "./approval-codes.ts";
import { help, readCommand, showStatus, type Command } from "./commands.ts";
import { AuditLog, readPeriod, shorten, showTime } from "./log.ts";
import { Messages } from "./messages.ts";
import { SavedCommands } from "./saved-commands.ts";
import { ToolRegistry } from "./tools.ts";

type Calls<T> = { [K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<R> : never };
/** The other processes. Each is undefined while that process is not connected. */
export type Links = {
  bridge(): Calls<BridgeHandlers> | undefined;
  agent(): Calls<AgentHandlers> | undefined;
  runner(internet: boolean): Calls<RunnerHandlers> | undefined;
  desktop(): Calls<DesktopHandlers> | undefined;
};

export type RequestRow = {
  id: string; parent_id: string | null; source: "text" | "voice"; text: string; sent_at: string; received_at: string;
  state: "queued" | "running" | "waiting" | "done" | "failed" | "expired" | "cancelled";
  route: Route | null; summary: string | null; tokens_used: number | null; failed_step: string | null;
  started_at: string | null; finished_at: string | null; attempts: number; private_read: number; changing: number;
};

/** What control remembers about a request while it is running or waiting for me. */
type Task = {
  id: string;
  usesAgent: boolean;
  activeMs: number; // time spent working, not counting time spent waiting for me
  activeSince: number | null;
  lastStep: string;
  announced: boolean;
  nextProgressMs: number;
  nextCheckInMs: number;
  resume: (() => void)[]; // continues once this task may run again
  gate: Promise<void> | null; // set while paused at a check-in
};
type Wait = { requestId: string; approval: boolean; byCode: boolean; answer: (text: string) => void; giveUp: (reason: Error) => void; deadline: number };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ANNOUNCE_AFTER = MINUTE;
const DUPLICATE_WITHIN = 2 * MINUTE;
const DELAYED_AFTER = 2 * MINUTE;
const MAX_APPROVAL = 3_000; // characters; longer messages are split
const RUN_WITHIN = 10 * MINUTE; // a command that reaches the laptop later is not run: I may no longer want it
const END_WITHIN = 12_000; // stop.ps1 waits 15 seconds
const MAX_ATTEMPTS = 2; // a request that keeps crashing the agent is given up

class Cancelled extends Error {}

export class Control {
  readonly log: AuditLog;
  readonly messages: Messages;
  readonly tools: ToolRegistry;
  readonly commands: SavedCommands;
  readonly #codes: ApprovalCodes;
  readonly config: Config;
  readonly folders: Folders;
  readonly db: DatabaseSync;
  #links: Links;
  #clock: () => number;
  #tasks = new Map<string, Task>();
  #waits = new Map<string, Wait>(); // by the ID of the message I must reply to
  #active: string | null = null; // one request runs at a time
  #backlogDone = false;
  #expired: string[] = [];
  #stopFile: string;
  #lastCleanup = 0;
  #voiceBusy = false;
  #problem: (since?: number) => string | null;
  #commandOff: boolean | null = null; // while stopping: whether the command that was on has ended
  #goodbye: string | null = null; // the message that says I am being stopped
  #claudePausedUntil = 0; // the Claude plan limit was reached

  /** `problem` returns a reason why the agent must not run, such as a failed permission check. */
  constructor(options: { db: DatabaseSync; config: Config; folders: Folders; links: Links; vault: Vault; clock?: () => number; problem?: (since?: number) => string | null }) {
    this.db = options.db;
    this.config = options.config;
    this.folders = options.folders;
    this.#links = options.links;
    this.#clock = options.clock ?? Date.now;
    this.#problem = options.problem ?? (() => null);
    const now = () => new Date(this.#clock());
    this.log = new AuditLog(this.db, now);
    this.tools = new ToolRegistry(this.db, this.folders.tools, now);
    this.commands = new SavedCommands(this.db, options.vault, now);
    this.#codes = new ApprovalCodes(this.folders.control, options.vault, () => this.#clock());
    this.messages = new Messages(this.db, (message) => this.#links.bridge()?.send(message) ?? null, now);
    this.#stopFile = join(this.folders.control, "stopped");
  }

  // ---------- start, connections and time ----------

  /** Deals with whatever was going on when the laptop or this process stopped. */
  recover(): void {
    const damage = this.log.verify();
    if (damage) {
      this.log.write({ event: "error", tool: "log check", detail: { reason: damage } });
      this.messages.add(null, `Warning: the action log was changed or damaged (${damage}).`);
    }
    for (const row of this.#rows("state = 'running'")) this.#afterCrash(row);
    for (const row of this.#rows("state = 'waiting'")) {
      const asked = this.db.prepare("SELECT 1 FROM approvals WHERE request_id = ? AND used_at IS NULL AND decision IS NULL").get(row.id);
      this.db.prepare("UPDATE approvals SET decision = 'expired' WHERE request_id = ? AND decision IS NULL").run(row.id);
      this.#finish(row.id, "cancelled", null);
      this.messages.add(row.id, `The laptop restarted while "${shorten(row.text, 80)}" was waiting for your reply${asked ? ", so that approval no longer works" : ""}.\n${this.#changesText(row.id)}\nPlease send the request again.`);
    }
  }

  backlogFinished(): void {
    this.#backlogDone = true;
    if (this.#expired.length) {
      const list = this.#expired.map((text) => `- ${shorten(text, 80)}`).join("\n");
      this.messages.add(null, `Skipped because ${this.#expired.length === 1 ? "it is" : "they are"} more than ${this.config.expiryHours} hours old:\n${list}`);
      this.#expired = [];
    }
    this.pump();
  }

  bridgeOnline(connected: boolean): void {
    // After a reconnect, wait for the new backlog: a stop command may be in it
    if (!connected) this.#backlogDone = false;
    else void this.messages.flush();
  }

  /** A process crashed or was restarted in the middle of its work. */
  agentGone(): void {
    for (const task of [...this.#tasks.values()].filter((task) => task.usesAgent)) {
      const row = this.request(task.id);
      this.#dropWaits(task.id, new Cancelled("The agent process stopped"));
      this.#release(task.id);
      this.#tasks.delete(task.id);
      if (row && (row.state === "running" || row.state === "waiting")) this.#afterCrash(row);
    }
  }

  #afterCrash(row: RequestRow): void {
    this.db.prepare("UPDATE approvals SET decision = 'expired' WHERE request_id = ? AND decision IS NULL").run(row.id);
    if (row.changing) {
      this.log.write({ requestId: row.id, event: "error", detail: { reason: "interrupted while changing something" } });
      this.#finish(row.id, "failed", "interrupted");
      this.messages.add(row.id, `"${shorten(row.text, 80)}" was interrupted, and I cannot tell whether its last step finished. I have not repeated it.\n${this.#changesText(row.id)}\nPlease check, then ask again if needed.`);
    } else if (row.attempts >= MAX_ATTEMPTS) {
      this.#finish(row.id, "failed", "interrupted");
      this.messages.add(row.id, `"${shorten(row.text, 80)}" was interrupted ${row.attempts} times, so I stopped trying.\nChanged: nothing.`);
    } else {
      this.#setState(row.id, "queued");
    }
  }

  /** Called every second. Handles everything that depends on time. */
  tick(): void {
    const now = this.#clock();
    for (const [messageId, wait] of this.#waits) {
      if (now < wait.deadline) continue;
      this.#waits.delete(messageId);
      this.db.prepare("UPDATE approvals SET decision = 'expired' WHERE message_id = ? AND decision IS NULL").run(messageId);
      wait.giveUp(new Cancelled("no reply"));
      this.cancel(wait.requestId, `Cancelled "${shorten(this.request(wait.requestId)?.text ?? "", 80)}", because there was no reply in ${wait.approval ? this.config.approvalHours : this.config.replyTimeoutHours} hours.`);
    }
    const task = this.#active ? this.#tasks.get(this.#active) : undefined;
    if (task && !task.gate) this.#progress(task, now);
    if (now - this.#lastCleanup > HOUR) {
      this.#lastCleanup = now;
      this.#cleanUp(now);
    }
    this.#announce();
    void this.messages.flush();
    this.pump();
  }

  /** The scripts leave a file when they start or stop everything. I am told once, not after every crash of one program. */
  #announce(): void {
    const [started, stopping] = ["announce-start", "announce-stop"].map((name) => join(this.folders.control, name)) as [string, string];
    if (existsSync(stopping)) {
      if (this.#commandOff === null) {
        this.#commandOff = false;
        void this.#endCommand().finally(() => (this.#commandOff = true));
      }
      if (!this.stopped && this.#links.bridge()) this.#goodbye ??= this.messages.add(null, `Stopped at the laptop, ${showTime(new Date(this.#clock()).toISOString())}. I stay off until I am started again there.`);
      if (this.#commandOff && (this.stopped || (this.#goodbye && this.messages.wasSent(this.#goodbye)))) {
        rmSync(stopping, { force: true }); // stop.ps1 waits for this
        this.#goodbye = null;
        this.#commandOff = null;
      }
      return;
    }
    if (!existsSync(started)) return;
    if (this.stopped) return rmSync(started, { force: true });
    const ready = this.#backlogDone && this.#links.bridge() && this.#links.agent() && this.#links.runner(false) && this.#links.runner(true);
    if (!ready || this.#problem(Date.now() - uptime() * 1_000)) return;
    rmSync(started, { force: true });
    this.messages.add(null, `The laptop agent is up and running.${this.#links.desktop() ? "" : " Nobody is signed in to Windows yet, so I cannot open applications or save files."}`);
  }

  #progress(task: Task, now: number): void {
    const worked = task.activeMs + (task.activeSince === null ? 0 : now - task.activeSince);
    if (worked >= task.nextCheckInMs) {
      task.nextCheckInMs += this.config.checkInMinutes * MINUTE;
      const minutes = Math.round(worked / MINUTE);
      const question = `"${shorten(this.request(task.id)?.text ?? "", 80)}" has been running for ${minutes} minutes and is paused.\nLast step: ${task.lastStep || "thinking"}.\nReply to this message with yes to continue or no to stop it.`;
      // The current step may finish, but no new one starts until I answer
      task.gate = this.#wait(task.id, question, false).then((answer) => {
        task.gate = null;
        if (!isYes(answer)) this.cancel(task.id, `Stopped.\n${this.#changesText(task.id)}`);
      }, () => { task.gate = null; });
      return;
    }
    if (!task.announced && worked >= ANNOUNCE_AFTER) {
      task.announced = true;
      this.messages.add(task.id, `Started: "${shorten(this.request(task.id)?.text ?? "", 80)}". This is taking more than a minute.`);
    }
    if (worked >= task.nextProgressMs) {
      task.nextProgressMs += this.config.progressEveryMinutes * MINUTE;
      this.messages.add(task.id, `Still working (${Math.round(worked / MINUTE)} minutes). Last step: ${task.lastStep || "thinking"}.`);
    }
  }

  #cleanUp(now: number): void {
    const unused = this.tools.unused();
    if (unused.length) this.messages.add(null, `Not used for six months: ${unused.join(", ")}. "disable tool <name>" turns one off. I will not mention these again.`);
    const unsent = JSON.stringify(this.db.prepare("SELECT message FROM outgoing WHERE sent_at IS NULL").all());
    const old = [this.folders.jobs, this.folders.outbox].filter((folder) => existsSync(folder)).flatMap((parent) => readdirSync(parent).map((entry) => ({ parent, entry })));
    for (const { parent, entry } of old) {
      const folder = join(parent, entry);
      try {
        if (!this.#tasks.has(entry) && !unsent.includes(entry) && now - statSync(folder).mtimeMs > 24 * HOUR) rmSync(folder, { recursive: true, force: true });
      } catch {
        // in use; the next clean-up tries again
      }
    }
  }

  // ---------- messages from me ----------

  receive(message: Incoming): void {
    if (this.messages.requestOf(message.id)) return; // one of the agent's own messages
    switch (message.kind) {
      case "text": return this.#receiveText(message);
      case "voice": {
        if (this.request(message.id)) return;
        this.db.prepare("INSERT OR IGNORE INTO voice_notes (id, sent_at, reply_to, audio) VALUES (?, ?, ?, ?)")
          .run(message.id, new Date(message.sentAt).toISOString(), message.replyTo, Buffer.from(message.audio, "base64"));
        return this.pump();
      }
      case "attachment":
        if (this.#seen(`attachment:${message.id}`)) return;
        this.messages.add(null, "Photos and files sent with a request are not supported yet. If the file is on the laptop, tell me its name.");
        return;
      case "edited": {
        const row = this.request(message.id);
        if (!row || this.#seen(`edited:${message.id}`)) return;
        this.messages.add(row.id, `I use the original text: "${shorten(row.text, 80)}". To change it, send a new request.`);
        return;
      }
      case "deleted":
        this.db.prepare("DELETE FROM voice_notes WHERE id = ?").run(message.id);
        if (this.request(message.id)?.state === "queued") {
          this.log.write({ requestId: message.id, event: "result", detail: { reason: "message deleted before it ran" } });
          this.#finish(message.id, "cancelled", null);
        }
    }
  }

  #receiveText(message: Extract<Incoming, { kind: "text" }>): void {
    if (this.request(message.id) || this.#seen(`reply:${message.id}`, false)) return;
    const text = message.marked ? message.text : (readMarker(message.text, this.config.marker) ?? message.text);
    if (message.replyTo && this.#receiveReply(message.replyTo, message.id, text, "text")) return;
    if (!message.marked && !(message.replyTo && this.messages.requestOf(message.replyTo))) return;
    if (isCode(text)) return this.#strayCode(message.id);
    this.#accept({ id: message.id, text, sentAt: message.sentAt, source: "text", replyTo: message.replyTo });
  }

  /** True if the reply answered something that was waiting, or was meant for an approval that is closed. */
  #receiveReply(replyTo: string, id: string, text: string, source: "text" | "voice"): boolean {
    if (readCommand(text)?.name === "stop") return false;
    const wait = this.#waits.get(replyTo);
    if (wait) {
      if (wait.approval && source === "voice" && (wait.byCode || isYes(text) || isNo(text))) {
        this.messages.add(wait.requestId, "Voice notes cannot approve anything, because a word could be misheard. Please type your answer as a reply to the approval message.");
        return true;
      }
      this.#seen(`reply:${id}`);
      this.#waits.delete(replyTo);
      wait.answer(text);
      return true;
    }
    if (!isYes(text) && !isNo(text) && !isCode(text)) return false; // an ordinary follow-up
    const known = this.messages.requestOf(replyTo);
    if (!known) return false;
    this.#seen(`reply:${id}`);
    const approval = this.db.prepare("SELECT decision FROM approvals WHERE message_id = ?").get(replyTo) as { decision: string | null } | undefined;
    this.messages.add(known.requestId, approval ? `That approval is no longer open (${approval.decision ?? "replaced"}), so nothing was done.` : "Nothing is waiting for an answer to that message, so nothing was done.");
    return true;
  }

  /** A code that is not a reply to an approval. It is not saved and does not reach Claude. */
  #strayCode(id: string): void {
    if (!this.#seen(`reply:${id}`)) this.messages.add(null, "A code only counts as a reply to the approval message it is for. I did nothing with this one.");
  }

  #accept(request: { id: string; text: string; sentAt: number; source: "text" | "voice"; replyTo: string | null }): void {
    const now = this.#clock();
    const sentAt = new Date(request.sentAt).toISOString();
    const parent = request.replyTo ? this.messages.requestOf(request.replyTo)?.requestId ?? null : null;
    const command = this.#read(request.text)?.name;
    const stop = command === "stop";
    const expired = !stop && command !== "off" && now - request.sentAt > this.config.expiryHours * HOUR;
    this.db.prepare(
      "INSERT INTO requests (id, parent_id, source, text, sent_at, received_at, state, private_read) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(request.id, parent, request.source, request.text, sentAt, new Date(now).toISOString(), expired ? "expired" : "queued",
      parent ? this.request(parent)!.private_read : 0);
    this.log.write({ requestId: request.id, event: "request", detail: { text: request.text, sentAt, source: request.source, ...(expired ? { reason: "too old" } : {}) } });

    if (stop) return this.#stop(request.id, sentAt);
    if (expired) return void this.#expired.push(request.text);
    if (this.stopped) {
      this.#finish(request.id, "cancelled", null);
      if (!this.#seen("told-stopped")) this.messages.add(request.id, "I am stopped, so I did not run this. Start me again at the laptop.");
      return;
    }
    if (command === "off") return void this.#off(request.id);
    const same = !parent && command !== "run" && // on, off and on again is not a mistake
      this.db.prepare(
      "SELECT id FROM requests WHERE id <> ? AND parent_id IS NULL AND lower(text) = lower(?) AND abs(julianday(sent_at) - julianday(?)) * 86400000 <= ? AND state <> 'cancelled'",
    ).get(request.id, request.text, sentAt, DUPLICATE_WITHIN);
    if (same) {
      this.log.write({ requestId: request.id, event: "result", detail: { reason: "same request sent twice within two minutes" } });
      return this.#finish(request.id, "cancelled", null);
    }
    this.pump();
  }

  async #nextVoiceNote(): Promise<void> {
    const note = this.db.prepare("SELECT * FROM voice_notes ORDER BY sent_at LIMIT 1").get() as { id: string; sent_at: string; reply_to: string | null; audio: Uint8Array } | undefined;
    const agent = this.#links.agent();
    if (!note || !agent || this.#voiceBusy) return;
    this.#voiceBusy = true;
    try {
      const { text, clear } = await agent.transcribe({ audio: Buffer.from(note.audio).toString("base64") });
      // Deleted while it was being transcribed: treat it as never sent
      if (!this.db.prepare("DELETE FROM voice_notes WHERE id = ?").run(note.id).changes) return;
      const request = afterKeyword(text, this.config.voiceKeyword);
      if (request === null && !note.reply_to) return; // a personal note: not kept and not logged
      const spoken = request ?? text;
      if (!clear) {
        this.messages.add(note.reply_to ? this.messages.requestOf(note.reply_to)?.requestId ?? null : null, `I heard: "${shorten(text, 300)}", but I am not sure. Please repeat it or type it.`);
        return;
      }
      if (note.reply_to && this.#receiveReply(note.reply_to, note.id, spoken, "voice")) return;
      if (isCode(spoken)) return this.#strayCode(note.id);
      this.#accept({ id: note.id, text: spoken, sentAt: Date.parse(note.sent_at), source: "voice", replyTo: note.reply_to });
    } catch (error) {
      if (!this.#links.agent()) return; // kept, and tried again when the agent is back
      this.db.prepare("DELETE FROM voice_notes WHERE id = ?").run(note.id);
      this.log.write({ event: "error", tool: "voice", detail: { reason: (error as Error).message } });
      this.messages.add(null, "I could not read a voice note. Please type the request.");
    } finally {
      this.#voiceBusy = false;
      this.pump();
    }
  }

  // ---------- running requests, one at a time ----------

  get stopped(): boolean {
    return existsSync(this.#stopFile);
  }

  pump(): void {
    if (this.#active || this.stopped) return;
    // A task that got its answer goes before new requests
    for (const task of this.#tasks.values()) {
      const resume = task.resume.shift();
      if (!resume) continue;
      this.#activate(task);
      for (const next of [resume, ...task.resume.splice(0)]) next();
      return;
    }
    if (!this.#backlogDone || !this.#links.bridge()) return;
    const problem = this.#problem();
    if (problem && this.#rows("state = 'queued' LIMIT 1").length && !this.#seen(`problem:${new Date(this.#clock()).toISOString().slice(0, 10)}:${problem}`)) {
      this.log.write({ event: "error", tool: "start check", detail: { reason: problem } });
      this.messages.add(null, `I cannot run requests: ${problem}. They stay in the queue.`);
    }
    const agentReady = !problem && !!this.#links.agent() && this.#clock() >= this.#claudePausedUntil;
    if (agentReady && this.db.prepare("SELECT 1 FROM voice_notes LIMIT 1").get()) return void this.#nextVoiceNote();
    for (const row of this.#rows("state = 'queued' ORDER BY sent_at, received_at")) {
      const command = this.#read(row.text);
      if (!command && !agentReady) continue; // exact commands still work without the agent
      void this.#run(row, command);
      return;
    }
  }

  async #run(row: RequestRow, command: Command | null): Promise<void> {
    const every = this.config.progressEveryMinutes * MINUTE;
    const task: Task = { id: row.id, usesAgent: !command, activeMs: 0, activeSince: null, lastStep: "", announced: false, nextProgressMs: every, nextCheckInMs: this.config.checkInMinutes * MINUTE, resume: [], gate: null };
    this.#tasks.set(row.id, task);
    this.#activate(task);
    this.db.prepare("UPDATE requests SET attempts = attempts + 1, started_at = ? WHERE id = ?").run(new Date(this.#clock()).toISOString(), row.id);
    const delayed = this.#clock() - Date.parse(row.sent_at) > DELAYED_AFTER;
    const quote = delayed ? { quote: { id: row.id, text: row.text } } : {};
    const heard = row.source === "voice" ? `Heard: "${shorten(row.text, 200)}"\n` : "";
    try {
      let result: RunResult;
      if (command && row.source === "voice" && ["undo", "tool", "command", "run"].includes(command.name)) {
        result = { ok: true, text: "Please type this command, because a word could be misheard.", summary: "", route: "direct", tokens: 0, failedStep: null };
      } else if (command) {
        const text = await this.#runCommand(row.id, command);
        result = { ok: true, text, summary: shorten(text, 300), route: "direct", tokens: 0, failedStep: null };
      } else {
        // The earlier task may have read private files after this message arrived, and its record is passed on here
        if (row.parent_id && this.request(row.parent_id)?.private_read) {
          this.markPrivate(row.id);
          row.private_read = 1;
        }
        result = await this.#links.agent()!.run({
          requestId: row.id, text: row.text, sentAt: row.sent_at, delayed,
          context: this.#context(row), privateRead: row.private_read === 1,
        });
      }
      if (this.#tasks.get(row.id) !== task) return; // cancelled meanwhile
      if (result.limitedUntil && !this.request(row.id)!.changing) {
        this.#claudePausedUntil = Date.parse(result.limitedUntil);
        this.db.prepare("UPDATE requests SET state = 'queued', attempts = attempts - 1 WHERE id = ?").run(row.id);
        this.messages.add(row.id, `The Claude plan limit is reached. I will run this after ${showTime(result.limitedUntil)}. Exact commands such as "status" still work.`);
        return;
      }
      this.db.prepare("UPDATE requests SET route = ?, tokens_used = ?, summary = ? WHERE id = ?").run(result.route, result.tokens, result.summary, row.id);
      const changed = result.ok ? "" : `\n${this.#changesText(row.id)}`;
      this.log.write({ requestId: row.id, event: "result", detail: { ok: result.ok, route: result.route, newCode: result.route === "new_code", tokens: result.tokens, seconds: Math.round(this.#worked(task) / 1000), failedStep: result.failedStep } });
      this.#finish(row.id, result.ok ? "done" : "failed", result.failedStep);
      this.messages.add(row.id, heard + result.text + changed, quote);
    } catch (error) {
      if (this.#tasks.get(row.id) !== task) return;
      if (!command && !this.#links.agent()) return this.#afterCrash(this.request(row.id)!);
      const reason = (error as Error).message;
      this.log.write({ requestId: row.id, event: "error", detail: { reason } });
      this.#finish(row.id, "failed", reason);
      this.messages.add(row.id, `${heard}I could not finish this.\nFailed at: ${error instanceof ShownError ? reason : task.lastStep || "starting the task"}.\n${this.#changesText(row.id)}`, quote);
    } finally {
      if (this.#tasks.get(row.id) === task) {
        this.#dropWaits(row.id, new Cancelled("The request has finished"));
        this.#release(row.id);
        this.#tasks.delete(row.id);
      }
      this.pump();
    }
  }

  async #runCommand(requestId: string, command: Command): Promise<string> {
    const desktop = () => {
      const link = this.#links.desktop();
      if (!link) throw new ShownError("Nobody is signed in to Windows, so I cannot do this until you sign in");
      return link;
    };
    this.intentNow(requestId, command.name, "tool" in command ? command.tool : "command" in command ? command.command : "period" in command ? command.period : "laptop");
    switch (command.name) {
      case "help": return help(this.config.marker);
      case "status": return showStatus(await desktop().status());
      case "stop": case "off": return ""; // handled when the message arrives
      case "tools": {
        const tools = this.tools.list();
        return tools.length
          ? `${tools.length} saved tools:\n${tools.map((tool) => `- ${tool.name}${tool.status === "active" ? "" : ` (${tool.status})`}: ${tool.description} Last run: ${tool.last_run_at ? showTime(tool.last_run_at) : "never"}.`).join("\n")}`
          : "There are no saved tools yet.";
      }
      case "commands": {
        const commands = this.commands.list();
        return commands.length
          ? `${commands.map(({ name, description, lasting, disabled }) => `- ${name}${disabled ? " (disabled)" : ""}${lasting ? ", until you send off, use the laptop or close the lid" : ""}: ${description}`).join("\n")}\nSend "${this.config.marker} ${commands[0]!.name}" to use one.`
          : `There are no commands yet. Ask for one, such as: ${this.config.marker} add a command that locks the laptop`;
      }
      case "run": return this.#startCommand(requestId, command.command, desktop());
      case "command": return this.#changeCommand(requestId, command);
      case "tool report": return this.toolReport();
      case "undo": {
        this.markChanging(requestId);
        const { done, message } = await desktop().undo();
        if (done) this.recordChange(requestId, message);
        return message;
      }
      case "log": {
        const period = readPeriod(command.period, new Date(this.#clock()));
        return period ? this.log.report(period.from, period.to) : 'I can report on "today", "yesterday", "this week", "last week" or "last 5 days".';
      }
      case "tool": {
        if (command.action === "disable" || command.action === "restore") return this.tools.setEnabled(command.tool, command.action === "restore");
        if (command.action === "previous") return this.tools.previousVersion(command.tool);
        const tool = this.tools.current(command.tool);
        if (!tool) return `There is no saved tool called ${command.tool}.`;
        const { inputs, internet, examples } = this.tools.summary(tool);
        return `${tool.name}, version ${tool.version} (${tool.status})\n${tool.description}\nNeeds: ${Object.keys(inputs).join(", ") || "nothing"}\nInternet: ${internet ? "yes" : "no"}\nExample: ${examples[0]}\nRuns: ${tool.runs}, failed: ${tool.failures}`;
      }
    }
  }

  // ---------- commands that I added ----------

  /** The fixed commands, then the ones I added. */
  #read(text: string): Command | null {
    return readCommand(text) ?? this.commands.read(text);
  }

  async #startCommand(requestId: string, name: string, desktop: Calls<DesktopHandlers>): Promise<string> {
    const sentAt = Date.parse(this.request(requestId)!.sent_at);
    if (this.#clock() - sentAt > RUN_WITHIN) return `I did not run ${name}, because the message is from ${showTime(new Date(sentAt).toISOString())}. Send it again if you still want it.`;
    const command = this.commands.get(name)!;
    if (command.disabled) return `${name} is disabled. "restore command ${name}" turns it back on.`;
    this.markChanging(requestId);
    // Noted first: if anything crashes from here on, desktopBack still tells me that it is no longer on
    const before = this.#on();
    if (command.lasting) this.#setOn(name);
    const { started, on, message } = await desktop.startCommand({ name, code: command.code, lasting: command.lasting });
    if (command.lasting && !on) this.#setOn(before);
    if (started) this.recordChange(requestId, `ran the command ${name}`);
    return on ? `${message} It ends when you send "${this.config.marker} off", use the laptop or close the lid.` : message;
  }

  async #changeCommand(requestId: string, { action, command: name }: Extract<Command, { name: "command" }>): Promise<string> {
    if (!this.commands.exists(name)) return `There is no command called ${name}.`;
    if (action === "disable") { // always possible, because it only takes something away
      this.commands.setEnabled(name, false);
      if (this.#on() === name) await this.#endCommand();
      return `${name} is disabled. "restore command ${name}" turns it back on.`;
    }
    if (action === "describe") {
      const command = this.commands.get(name)!;
      return `${name}${command.disabled ? " (disabled)" : ""}: ${command.description}\n\`\`\`${command.code}\`\`\``;
    }
    const verb = action === "remove" ? "Remove" : "Restore";
    const { approved } = await this.approve(requestId, async () => ({ action: { kind: `${action} command`, name }, text: `${verb} the command ${name}` }), true);
    if (!approved) return "Not approved. Nothing was changed.";
    this.markChanging(requestId);
    if (action === "remove") {
      this.commands.remove(name);
      if (this.#on() === name) await this.#endCommand();
    }
    else this.commands.setEnabled(name, true);
    this.recordChange(requestId, `${action}d the command ${name}`);
    return `${name} is ${action}d.`;
  }

  /** Runs at once, also while a request is busy. */
  async #off(requestId: string): Promise<void> {
    this.#finish(requestId, "done", null);
    // Sent before this "off", but still waiting for its turn
    for (const row of this.#rows("state = 'queued'")) if (this.#read(row.text)?.name === "run") this.cancel(row.id, null);
    const text = await this.#endCommand();
    this.log.write({ requestId, event: "result", tool: "off", detail: { text } });
    this.messages.add(requestId, text);
  }

  /** Whatever happens here, no command stays on: desktopBack ends one that is still on although it is not noted. */
  async #endCommand(): Promise<string> {
    const name = this.#on();
    this.#setOn(undefined);
    const desktop = this.#links.desktop();
    const answer = await Promise.race([desktop?.endCommand().catch(() => undefined), delay(END_WITHIN, undefined, { ref: false })]);
    if (answer) return answer.ended ? `${answer.ended} is off.` : "No command was on.";
    return name ? `I could not confirm that ${name} is off, because the part that runs it does not answer. It ends as soon as that part hears me.` : "No command was on.";
  }

  commandEnded({ name, reason, detail }: { name: string; reason: CommandEnd; detail: string | null }): void {
    if (this.#on() === name) this.#setOn(undefined);
    this.log.write({ event: "result", tool: "command", target: name, detail: { reason, detail } });
    if (reason === "off") return void (detail && this.messages.add(null, `${name}: ${detail}.`));
    const why = { used: "because you are using the laptop", lid: "because the lid was closed", time: "because it was on for 24 hours", finished: "because its script was done", failed: `because something went wrong: ${detail}` }[reason];
    this.messages.add(null, `${name} ended, ${why}.${detail && reason !== "failed" ? ` But ${detail}.` : ""}`);
  }

  /** desktop has connected. A command that was on did not survive if desktop or the laptop was restarted. */
  async desktopBack(): Promise<void> {
    const running = await this.#links.desktop()?.runningCommand().catch(() => null);
    const name = this.#on();
    if (!running || running.name === name) return;
    if (running.name && (!name || this.stopped)) return void (await this.#endCommand()); // I said "off" or "stop" while it could not hear me
    if (!name) return;
    this.commandEnded({ name, reason: "failed", detail: "the laptop or a part of me was restarted" });
  }

  #on = () => (this.db.prepare("SELECT value FROM notes WHERE key = 'command-on'").get() as { value: string } | undefined)?.value;
  #setOn = (name: string | undefined) => void (name
    ? this.db.prepare("INSERT OR REPLACE INTO notes (key, value) VALUES ('command-on', ?)").run(name)
    : this.db.prepare("DELETE FROM notes WHERE key = 'command-on'").run());

  toolReport(): string {
    const routes = this.db.prepare("SELECT route, count(*) AS n, avg(tokens_used) AS tokens FROM requests WHERE state = 'done' AND route IS NOT NULL GROUP BY route").all() as { route: Route; n: number; tokens: number }[];
    const of = (...names: Route[]) => routes.filter(({ route }) => names.includes(route));
    const count = (rows: typeof routes) => rows.reduce((sum, { n }) => sum + n, 0);
    const average = (rows: typeof routes) => (count(rows) ? Math.round(rows.reduce((sum, { n, tokens }) => sum + n * tokens, 0) / count(rows)).toLocaleString("en-IN") : "none yet");
    const [reused, built] = [of("saved_tool"), of("new_code", "adapted")];
    const failing = this.tools.list().filter((tool) => tool.failures > 0).sort((a, b) => b.failures - a.failures).slice(0, 3);
    return `Requests that reused a saved tool: ${count(reused)}\nRequests that needed new or adapted code: ${count(built)}\nAverage tokens with a saved tool: ${average(reused)}\nAverage tokens with new code: ${average(built)}\n` +
      (failing.length ? `Fail most: ${failing.map((tool) => `${tool.name} (${tool.failures} of ${tool.runs})`).join(", ")}` : "No tool has failed.");
  }

  #stop(stopId: string, sentAt: string): void {
    writeFileSync(this.#stopFile, sentAt); // stays until someone at the laptop removes it (SR-09)
    this.log.write({ requestId: stopId, event: "stop" });
    const open = this.#rows("state IN ('queued','running','waiting')").filter((row) => row.id !== stopId);
    const interrupted = open.filter((row) => row.state !== "queued");
    for (const row of open) this.cancel(row.id, null);
    void this.#links.runner(false)?.kill({}).catch(() => {});
    void this.#links.runner(true)?.kill({}).catch(() => {});
    void this.#endCommand();
    this.db.prepare("DELETE FROM voice_notes").run();
    this.db.prepare("DELETE FROM notes WHERE key = 'told-stopped'").run();
    this.#finish(stopId, "done", null);
    const changes = interrupted.map((row) => `"${shorten(row.text, 60)}" was halted. ${this.#changesText(row.id)}`);
    this.messages.add(stopId, [`Stopped. ${open.length} request${open.length === 1 ? "" : "s"} cancelled.`, ...changes, "I accept nothing more until I am started again at the laptop."].join("\n"));
  }

  /** Ends a request and stops whatever it was doing. */
  cancel(requestId: string, message: string | null): void {
    const row = this.request(requestId);
    if (!row || !["queued", "running", "waiting"].includes(row.state)) return;
    this.#finish(requestId, "cancelled", null);
    this.db.prepare("UPDATE approvals SET decision = 'expired' WHERE request_id = ? AND decision IS NULL").run(requestId);
    this.log.write({ requestId, event: "result", detail: { reason: "cancelled" } });
    if (this.#tasks.has(requestId)) {
      void this.#links.agent()?.abort({ requestId }).catch(() => {});
      void this.#links.runner(false)?.kill({ jobId: requestId }).catch(() => {});
      void this.#links.runner(true)?.kill({ jobId: requestId }).catch(() => {});
      this.#dropWaits(requestId, new Cancelled("The request was cancelled"));
      this.#release(requestId);
      this.#tasks.delete(requestId);
    }
    if (message) this.messages.add(requestId, message);
    this.pump();
  }

  // ---------- questions and approvals ----------

  /** Asks me something and waits for a reply to that exact message. Other requests may run meanwhile. */
  async #wait(requestId: string, text: string, approval: boolean, beforeSend?: (messageId: string) => void, byCode = false): Promise<string> {
    const task = this.#task(requestId);
    const messageId = this.messages.add(requestId, text);
    beforeSend?.(messageId);
    const hours = approval ? this.config.approvalHours : this.config.replyTimeoutHours;
    const reply = new Promise<string>((answer, giveUp) => {
      this.#waits.set(messageId, { requestId, approval, byCode, answer, giveUp, deadline: this.#clock() + hours * HOUR });
    });
    this.#setState(requestId, "waiting");
    this.#release(requestId);
    this.pump();
    const text_ = await reply;
    await new Promise<void>((resume) => {
      task.resume.push(resume);
      if (this.#active === requestId) task.resume.splice(0).forEach((next) => next());
      else this.pump();
    });
    this.#task(requestId); // throws if it was cancelled while it waited for its turn
    return text_;
  }

  async ask(requestId: string, question: string, options: string[] = []): Promise<string> {
    const list = options.map((option, index) => `${index + 1}. ${option}`).join("\n");
    const how = options.length ? "Reply to this message with a number:" : "Reply to this message with your answer.";
    const answer = await this.#wait(requestId, options.length ? `${question} ${how}\n${list}` : `${question}\n${how}`, false);
    const number = /^\s*(\d{1,2})[.)]?\s*$/.exec(answer);
    return number && options[Number(number[1]) - 1] ? `${number[1]}. ${options[Number(number[1]) - 1]}` : answer;
  }

  /**
   * Shows me one exact action and returns whether I approved it. `describe` is called again after my reply:
   * if anything about the action changed in the meantime, the approval does not count and I am asked again (SR-16).
   * With `byCode`, only a code from my authenticator app approves it.
   */
  async approve(requestId: string, describe: () => Promise<{ action: Record<string, unknown>; text: string }>, byCode = false): Promise<Answer> {
    for (;;) {
      const noCodes = byCode && this.#codes.problem();
      if (noCodes) throw new ShownError(noCodes);
      const { action, text } = await describe();
      // What I read must be everything, in one message: nothing hidden as a secret and nothing pushed out of sight
      if (removeSecrets(text).found) throw new ShownError("This was not done, because its description contains what looks like a password or key, which I would have to hide from you");
      if (text.length > MAX_APPROVAL) throw new ShownError("This was not done, because its description is too long to show you in one message");
      const hash = sha256(canonicalJson({ requestId, ...action }));
      let messageId = "";
      const reply = await this.#wait(requestId, `Approval needed\n${text}\nReply to this message with ${byCode ? "the 6-digit code from your authenticator app, or no" : "yes or no"}.`, true, (id) => {
        messageId = id;
        this.db.prepare("INSERT INTO approvals (request_id, message_id, action, action_hash, expires_at) VALUES (?, ?, ?, ?, ?)")
          .run(requestId, id, text, hash, new Date(this.#clock() + this.config.approvalHours * HOUR).toISOString());
        this.log.write({ requestId, event: "approval", target: text, detail: { asked: true, actionHash: hash } });
      }, byCode);
      const mistyped = byCode && hasCode(reply) && !isCode(reply); // such as "code 123456": not a wrong try, and not a comment for Claude
      const yes = byCode ? isCode(reply) && this.#codes.accept(reply) : isYes(reply);
      const now = new Date(this.#clock()).toISOString();
      // One statement both checks and uses the approval, so it can never count twice
      const used = this.db.prepare(
        "UPDATE approvals SET decision = ?, used_at = ? WHERE message_id = ? AND decision IS NULL AND used_at IS NULL AND expires_at > ?",
      ).run(yes ? "yes" : "no", now, messageId, now).changes === 1;
      this.log.write({ requestId, event: "approval", target: text, detail: { decision: yes && used ? "yes" : "no", actionHash: hash } });
      if (byCode && !yes && (isCode(reply) || isYes(reply) || mistyped)) {
        this.messages.add(requestId, mistyped ? "Please send only the 6 digits, or no." : isYes(reply) ? "This needs a code instead of yes." : "That code is wrong, too old or already used.");
        continue;
      }
      if (!yes || !used) return { approved: false, comment: isNo(reply) || isCode(reply) ? null : reply };
      if (sha256(canonicalJson({ requestId, ...(await describe()).action })) === hash) return { approved: true, comment: null };
      this.messages.add(requestId, "Something changed after you approved this, so I did not do it. Here it is again:");
    }
  }

  // ---------- used by the calls the agent makes ----------

  /** Saves what is about to happen. The action may only start after this returns (AR-03). */
  async intent(requestId: string, tool: string, target: string, detail?: unknown): Promise<void> {
    const task = this.#task(requestId);
    if (task.gate) await task.gate;
    this.intentNow(requestId, tool, target, detail);
  }

  checkRunning(requestId: string): void {
    this.#task(requestId);
  }

  /** Control's own record of what the agent makes it do. It does not depend on what the agent reports about itself. */
  async carryOut(requestId: string, method: string, target: string): Promise<void> {
    const task = this.#task(requestId);
    if (task.gate) await task.gate;
    this.#task(requestId);
    this.log.write({ requestId, event: "intent", tool: method, target, detail: { by: "control" } });
  }

  /** Remembers files that the agent made or changed, because opening one could contact a website. */
  rememberFile(path: string): void {
    this.#seen(`made:${(existsSync(path) ? realPath(path) : path).toLowerCase()}`);
  }
  madeByAgent(path: string): boolean {
    return this.#seen(`made:${path.toLowerCase()}`, false);
  }

  intentNow(requestId: string, tool: string, target: string, detail?: unknown): void {
    const task = this.#task(requestId);
    task.lastStep = tool.replaceAll("_", " ");
    this.log.write({ requestId, event: "intent", tool, target, detail });
  }

  /** Throws unless the request is really in progress. */
  #task(requestId: string): Task {
    const task = this.#tasks.get(requestId);
    if (!task || this.stopped) throw new ShownError("This request is no longer running");
    return task;
  }

  request(id: string): RequestRow | undefined {
    return this.db.prepare("SELECT * FROM requests WHERE id = ?").get(id) as RequestRow | undefined;
  }

  markPrivate(requestId: string): void {
    this.db.prepare("UPDATE requests SET private_read = 1 WHERE id = ?").run(requestId);
  }

  /** From here on the request is not repeated after a crash. */
  markChanging(requestId: string): void {
    this.#task(requestId);
    this.db.prepare("UPDATE requests SET changing = 1 WHERE id = ?").run(requestId);
  }

  recordChange(requestId: string, text: string): void {
    this.db.prepare("INSERT INTO changes (request_id, text) VALUES (?, ?)").run(requestId, text);
  }

  // ---------- small helpers ----------

  #changesText(requestId: string): string {
    const rows = this.db.prepare("SELECT text FROM changes WHERE request_id = ?").all(requestId) as { text: string }[];
    return rows.length ? `Changed: ${rows.map(({ text }) => text).join("; ")}` : "Changed: nothing.";
  }

  #context(row: RequestRow): string | null {
    const parent = row.parent_id ? this.request(row.parent_id) : undefined;
    if (!parent) return null;
    const changes = this.db.prepare("SELECT text FROM changes WHERE request_id = ?").all(parent.id) as { text: string }[];
    return [
      `Earlier request: ${shorten(parent.text, 500)}`,
      `Outcome: ${parent.state}. ${(parent.summary ?? "").slice(0, 6_000)}`,
      ...changes.map(({ text }) => `Changed: ${text}`),
    ].join("\n");
  }

  #rows(where: string): RequestRow[] {
    return this.db.prepare(`SELECT * FROM requests WHERE ${where}`).all() as unknown as RequestRow[];
  }

  #setState(id: string, state: RequestRow["state"]): void {
    this.db.prepare("UPDATE requests SET state = ? WHERE id = ?").run(state, id);
  }

  #finish(id: string, state: "done" | "failed" | "cancelled", failedStep: string | null): void {
    this.db.prepare("UPDATE requests SET state = ?, failed_step = ?, finished_at = ? WHERE id = ?").run(state, failedStep, new Date(this.#clock()).toISOString(), id);
  }

  #activate(task: Task): void {
    this.#active = task.id;
    task.activeSince = this.#clock();
    this.#setState(task.id, "running");
  }

  #release(id: string): void {
    const task = this.#tasks.get(id);
    if (task) {
      task.activeMs = this.#worked(task);
      task.activeSince = null;
    }
    if (this.#active === id) this.#active = null;
  }

  #worked(task: Task): number {
    return task.activeMs + (task.activeSince === null ? 0 : this.#clock() - task.activeSince);
  }

  #dropWaits(requestId: string, reason: Error): void {
    for (const [messageId, wait] of this.#waits) {
      if (wait.requestId !== requestId) continue;
      this.#waits.delete(messageId);
      wait.giveUp(reason);
    }
    // Tasks waiting for their turn wake up and find that they were cancelled
    for (const next of this.#tasks.get(requestId)?.resume.splice(0) ?? []) queueMicrotask(next);
  }

  /** Remembers small things that must happen only once. Returns true if it already happened. */
  #seen(key: string, remember = true): boolean {
    if (!remember) return !!this.db.prepare("SELECT 1 FROM notes WHERE key = ?").get(key);
    return this.db.prepare("INSERT OR IGNORE INTO notes (key, value) VALUES (?, ?)").run(key, new Date(this.#clock()).toISOString()).changes === 0;
  }
}

// Only these exact words count. Anything else is treated as a correction, never as approval.
const isYes = (text: string) => /^\s*yes\s*[.!]*\s*$/i.test(text);
const isCode = (text: string) => /^\s*\d{3}\s?\d{3}\s*$/.test(text);
const hasCode = (text: string) => /\d(?:[\s-]?\d){4,7}/.test(text);
const isNo = (text: string) => /^\s*no\s*[.!]*\s*$/i.test(text);
