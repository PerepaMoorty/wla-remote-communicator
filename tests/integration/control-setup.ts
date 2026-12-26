import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { configSchema, dataFolders, sha256, type Incoming, type Outgoing, type RunRequest, type RunResult } from "@wla/shared";
import { agentCalls } from "../../packages/control/src/agent-calls.ts";
import { Control, type Links } from "../../packages/control/src/control.ts";
import { openDatabase } from "../../packages/control/src/database.ts";
import { testFolder } from "../helpers.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setImmediate(done)); };

const open = new Map<TestContext, Set<{ close(): void }>>();

/** The real control process with stand-ins for the other processes and a clock the test moves. */
export function setUp(t: TestContext, options: { root?: string; run?: (request: RunRequest) => Promise<RunResult> } = {}) {
  if (!open.has(t)) {
    open.set(t, new Set());
    t.after(() => open.get(t)!.forEach((db) => db.close())); // registered first, so it runs before the folder is deleted
  }
  const root = options.root ?? testFolder(t);
  const folders = dataFolders(root);
  for (const folder of [folders.jobs, folders.outbox, folders.control, folders.tools]) mkdirSync(folder, { recursive: true });
  const documents = join(root, "Documents");
  mkdirSync(join(documents, "Agent Output"), { recursive: true });
  const config = configSchema.parse({ allowedRoots: [documents], outputFolder: join(documents, "Agent Output") });
  const sent: Outgoing[] = [];
  const calls: { to: string; method: string; params: any }[] = [];
  const online = { bridge: true, agent: true, desktop: true, runner: true };
  const time = { now: Date.parse("2027-01-05T06:00:00Z") };
  const running = new Map<string, { request: RunRequest; finish: (result?: Partial<RunResult>) => void; crash: () => void }>();
  const recorder = (to: string, answers: Record<string, (params: any) => unknown>): any =>
    new Proxy({}, { get: (_, method: string) => async (params: any) => { calls.push({ to, method, params }); return answers[method]?.(params); } });
  const agentAnswers: Record<string, (params: any) => unknown> = {
    run: options.run ?? ((request: RunRequest) => new Promise<RunResult>((resolve, reject) => running.set(request.requestId, {
      request,
      finish: (result = {}) => resolve({ ok: true, text: `Done: ${request.text}`, summary: request.text, route: "builtin", tokens: 100, failedStep: null, ...result }),
      crash: () => reject(new Error("The connection closed")),
    }))),
  };
  const agent = recorder("agent", agentAnswers);
  const answers = {
    desktop: {
      status: () => ({ cpuPercent: 14, memory: { usedGB: 9.1, totalGB: 16 }, disks: [{ drive: "C:", freeGB: 182, totalGB: 512 }], battery: { percent: 76, charging: true }, apps: ["Chrome", "Word"] }),
      open: () => ({ opened: true, message: "Opened" }), close: () => ({ closed: true, message: "Closed" }),
      replace: () => ({ done: true, message: "Replaced", backup: "b" }), saveNew: (p: any) => ({ done: true, message: "Saved", path: p.target }),
      undo: () => ({ done: true, message: "Restored plan.docx" }),
      checkCommand: () => ({ problem: null }), startCommand: (p: any) => ({ started: true, on: p.lasting, message: `${p.name} is ${p.lasting ? "on" : "done"}.` }),
      endCommand: () => ({ ended: null }), runningCommand: () => ({ name: null }),
    } as Record<string, (params: any) => unknown>,
    runner: { run: () => ({ ok: true, text: "", outputs: [], problem: null }), addPackage: () => ({ ok: true, message: "Installed" }), download: () => ({ ok: true, text: "", outputs: [], problem: null }) } as Record<string, (params: any) => unknown>,
  };
  const bridge = { send: async (message: Outgoing) => { if (!online.bridge) throw new Error("The connection closed"); const problem = h.refuse(); if (problem) throw new Error(problem); sent.push(message); } };
  const links: Links = {
    bridge: () => (online.bridge ? bridge : undefined),
    agent: () => (online.agent ? agent : undefined),
    runner: () => (online.runner ? recorder("runner", answers.runner) : undefined),
    desktop: () => (online.desktop ? recorder("desktop", answers.desktop) : undefined),
  };
  const db = openDatabase(folders.control);
  // Notices a change, as the real one does, without starting PowerShell for every test
  const vault = {
    encrypt: (data: string | Uint8Array) => Buffer.from(JSON.stringify({ data: Buffer.from(data).toString("base64"), check: sha256(data) })),
    decrypt: (sealed: Uint8Array) => {
      const { data, check } = JSON.parse(Buffer.from(sealed).toString());
      const opened = Buffer.from(data, "base64");
      if (sha256(opened) !== check) throw new Error("changed");
      return opened;
    },
  };
  const control = new Control({ db, config, folders, links, vault, clock: () => time.now });
  const gmail = { accounts: () => ["work"], findSent: async () => [], createDraft: async (p: any) => ({ draftId: "d1", ...p }), updateDraft: async (p: any) => ({ draftId: "d1", account: "work", to: "a@example.com", subject: "s", body: "b", ...p }) };
  const patterns = { get: () => null, save: () => {}, countUse: () => 1, kinds: () => [] };
  const api: any = agentCalls(control, links, gmail, patterns);
  let next = 0;
  const h = {
    refuse: (): string | null => null,
    root, folders, documents, config, sent, vault, calls, online, time, running, db, control, api, answers,
    answersFor: (method: string, answer: (params: any) => unknown) => void (agentAnswers[method] = answer),
    texts: () => sent.map((message) => message.text ?? ""),
    last: () => sent.at(-1)?.text ?? "",
    /** Sends a WhatsApp text to control and returns its message ID. */
    async say(text: string, more: { replyTo?: string; ago?: number; id?: string; marked?: boolean } = {}) {
      const id = more.id ?? `M${++next}`;
      control.receive({ kind: "text", id, sentAt: time.now - (more.ago ?? 0), text, marked: more.marked ?? !more.replyTo, replyTo: more.replyTo ?? null } as Incoming);
      await settle();
      return id;
    },
    /** Waits for the next approval message, which is sent only after files have been read. */
    async approval() {
      for (let i = 0; i < 300; i++) {
        const row = db.prepare("SELECT message_id FROM approvals WHERE decision IS NULL ORDER BY id DESC LIMIT 1").get() as { message_id: string } | undefined;
        const message = row && sent.find(({ id }) => id === row.message_id);
        if (message) return message;
        await new Promise((done) => setTimeout(done, 10));
      }
      throw new Error("No approval message was sent");
    },
    async pass(ms: number, step = MINUTE) {
      for (let left = ms; left > 0; left -= step) {
        time.now += Math.min(step, left);
        control.tick();
        await settle();
      }
    },
    state: (id: string) => control.request(id)?.state,
    jobFile(requestId: string, name: string, content: string) {
      const file = join(folders.jobs, requestId, name);
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, content);
      return file;
    },
    close: () => void (open.get(t)!.delete(db) && db.close()),
  };
  open.get(t)!.add(db);
  return h;
}
/** Control after the backlog has arrived, ready to run requests. */
export async function ready(t: TestContext, options: Parameters<typeof setUp>[1] = {}) {
  const h = setUp(t, options);
  h.control.backlogFinished();
  await settle();
  return h;
}
