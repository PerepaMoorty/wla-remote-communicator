import type { ToolManifest } from "./manifest.ts";

// What each process may ask of another. Every message goes through control, which approves and logs it.

// ---------- bridge -> control ----------
/** Every message ID the agent sends starts with this, so replies to it are recognised without a lookup. */
export const AGENT_ID_PREFIX = "3EB0574C41";
export const REPLY_PREFIX = "[Agent]";

export type Incoming =
  | { kind: "text"; id: string; sentAt: number; text: string; marked: boolean; replyTo: string | null }
  | { kind: "voice"; id: string; sentAt: number; audio: string; replyTo: string | null } // base64
  | { kind: "attachment"; id: string; sentAt: number; replyTo: string | null }
  | { kind: "edited" | "deleted"; id: string }; // id of the message that was changed

export type BridgeCalls = {
  incoming: (message: Incoming) => void; // returns once control has saved it
  backlogFinished: () => void;
  online: (state: { connected: boolean }) => void;
};

// ---------- control -> bridge ----------
export type Outgoing = {
  id: string; // chosen by control, so sending again after a crash cannot create a second message
  text?: string;
  file?: { path: string; sha256: string; name: string; as: "document" | "photo" };
  quote?: { id: string; text: string };
};
export type BridgeHandlers = { send: (message: Outgoing) => void };

// ---------- control -> agent ----------
export type Route = "direct" | "builtin" | "saved_tool" | "adapted" | "new_code";
export type RunRequest = {
  requestId: string;
  text: string;
  sentAt: string; // UTC
  delayed: boolean;
  context: string | null; // short record of the task this follows up
  privateRead: boolean; // carried over from the task this follows up
};
export type RunResult = { ok: boolean; text: string; summary: string; route: Route; tokens: number; failedStep: string | null; limitedUntil?: string }; // limitedUntil: the Claude plan limit was reached; run it again then
export type AgentHandlers = {
  run: (request: RunRequest) => RunResult;
  abort: (p: { requestId: string }) => void;
  transcribe: (p: { audio: string }) => { text: string; clear: boolean };
};

// ---------- agent -> control ----------
export type FileRef = { path: string; name: string };
export type JobOutput = { name: string; path: string; size: number };
export type JobResult = { ok: boolean; text: string; outputs: JobOutput[]; problem: string | null };
export type ToolSummary = { name: string; version: number; description: string; examples: string[]; inputs: ToolManifest["inputs"]; internet: boolean };
export type EmailSample = { id: string; date: string; to: string; subject: string; text: string };
export type Draft = { draftId: string; account: string; to: string; subject: string; body: string };
export type Answer = { approved: boolean; comment: string | null };

/** A command that I add from WhatsApp: a small script that only the closed place in desktop may run. */
export type SavedCommand = { name: string; description: string; lasting: boolean; code: string };

export type AgentCalls = {
  // Hook: control saves the intent before replying. It waits while a task is paused and fails after a stop.
  intent: (p: { requestId: string; tool: string; target: string; detail?: unknown }) => void;
  blocked: (p: { requestId: string; tool: string; target: string; reason: string }) => void;
  result: (p: { requestId: string; tool: string; target: string; ok: boolean; detail?: unknown }) => void;
  privateRead: (p: { requestId: string }) => void;
  webAllowed: (p: { requestId: string; what: string }) => Answer; // asks me only after private text was read

  say: (p: { requestId: string; text: string }) => void;
  ask: (p: { requestId: string; question: string; options?: string[] }) => { answer: string };
  sendFile: (p: { requestId: string; outboxFile: string; sha256: string; name: string; caption?: string }) => void;

  status: () => LaptopStatus;
  openItem: (p: { requestId: string; app?: string; path?: string }) => { opened: boolean; message: string };
  closeApp: (p: { requestId: string; app: string }) => { closed: boolean; message: string };

  // Each of these asks for my approval inside control, then carries out exactly what was approved
  replaceFile: (p: { requestId: string; original: string; originalSha256: string; replica: string; summary: string }) => Answer & { message: string };
  saveNewFile: (p: { requestId: string; source: string; target: string }) => Answer & { message: string };
  saveOutput: (p: { requestId: string; source: string; name: string }) => { path: string }; // Agent Output folder, no approval
  runCode: (p: { requestId: string; folder: string; internet?: boolean; reason?: string }) => JobResult & { approved: boolean; comment: string | null };
  addPackage: (p: { requestId: string; folder: string; name: string; version: string; reason: string }) => Answer & { message: string };
  download: (p: { requestId: string; url: string; folder: string }) => JobResult;

  findTools: (p: { query: string }) => ToolSummary[];
  toolFolder: (p: { name: string }) => { folder: string; version: number }; // for adapting or repairing a copy
  runTool: (p: { requestId: string; name: string; folder: string }) => JobResult & { approved: boolean; comment: string | null };
  saveTool: (p: { requestId: string; folder: string; replaces?: string }) => Answer & { name: string; version: number };

  savedCommands: () => { name: string; description: string; lasting: boolean; disabled: boolean }[];
  saveCommand: (p: SavedCommand & { requestId: string }) => Answer & { message: string }; // approved with a code, not with yes

  findSentEmails: (p: { requestId: string; account: string; query: string }) => EmailSample[];
  emailAccounts: () => string[];
  getPattern: (p: { requestId: string; account: string; kind: string }) => { pattern: { notes: string; fresh: boolean } | null; otherKinds: string[] };
  savePattern: (p: { requestId: string; account: string; kind: string; notes: string }) => void;
  createDraft: (p: { requestId: string; account: string; to: string; subject: string; body: string; kind?: string }) => Draft & { uses: number };
  updateDraft: (p: { requestId: string; draftId: string; to?: string; subject?: string; body?: string }) => Draft;

  readLog: (p: { requestId: string; from: string; to: string }) => string;
};

// ---------- control -> runner ----------
export type RunnerHandlers = {
  /** Runs <folder>/main.py inside an app container and a job object. See packages/runner/README.md for the folder layout. */
  run: (p: { jobId: string; folder: string; internet: boolean; minutes: number; memoryGB: number; diskGB: number; toolFolder?: string; toolHash?: string; jobHash?: string }) => JobResult;
  kill: (p: { jobId?: string }) => void; // no jobId: end everything
  addPackage: (p: { jobId: string; folder: string; name: string; version: string }) => { ok: boolean; message: string };
  download: (p: { jobId: string; folder: string; url: string }) => JobResult;
};

// ---------- control -> desktop ----------
export type LaptopStatus = {
  cpuPercent: number;
  memory: { usedGB: number; totalGB: number };
  disks: { drive: string; freeGB: number; totalGB: number }[];
  battery: { percent: number; charging: boolean } | null; // null: no battery found
  apps: string[]; // names only; window titles can reveal secured file names
};
export type DesktopHandlers = {
  status: () => LaptopStatus;
  open: (p: { app?: string; path?: string }) => { opened: boolean; message: string };
  close: (p: { app: string }) => { closed: boolean; message: string };
  replace: (p: { original: string; originalSha256: string; replica: string; replicaSha256: string }) => { done: boolean; message: string; backup: string | null };
  saveNew: (p: { source: string; sha256: string; target: string }) => { done: boolean; message: string; path: string | null };
  undo: () => { done: boolean; message: string };
  notify: (p: { title: string; text: string }) => void;
  checkCommand: (p: { code: string }) => { problem: string | null }; // reads the script, does not run it
  startCommand: (p: { name: string; code: string; lasting: boolean }) => { started: boolean; on: boolean; message: string }; // on: it is a lasting one, and still running
  endCommand: () => { ended: string | null }; // name of the command that was on
  runningCommand: () => { name: string | null };
};

// ---------- desktop -> control ----------
/** Why a command ended: I sent "off", I used the laptop, I closed the lid, the time limit, its script was done, or something went wrong. */
export type CommandEnd = "off" | "used" | "lid" | "time" | "finished" | "failed";
export type DesktopCalls = {
  commandEnded: (p: { name: string; reason: CommandEnd; detail: string | null }) => void;
};
