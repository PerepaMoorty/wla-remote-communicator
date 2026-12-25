import { basename, dirname, extname, join } from "node:path";
import {
  hashFile, hashFolder, isInside, realPath, sha256, ShownError,
  type AgentCalls, type Draft, type EmailSample, type Handlers, type JobResult, type Outgoing,
} from "@wla/shared";
import { readFileSync } from "node:fs";
import type { Control, Links } from "./control.ts";
import { shorten } from "./log.ts";

/** What the Gmail module offers. There is no function that sends or deletes mail (SR-06). */
export type Gmail = {
  accounts(): string[];
  findSent(account: string, query: string, limit?: number): Promise<EmailSample[]>;
  createDraft(p: { account: string; to: string; subject: string; body: string }): Promise<Draft>;
  updateDraft(p: { draftId: string; to?: string; subject?: string; body?: string }): Promise<Draft>;
};
export type Patterns = {
  get(account: string, kind: string): { notes: string; fresh: boolean; uses: number } | null;
  save(account: string, kind: string, notes: string): void;
  countUse(account: string, kind: string): number;
  kinds(account: string): string[];
};

const PHOTO_TYPES = new Set([".jpg", ".jpeg", ".png", ".webp"]);

type Async<T> = { [K in keyof T]: T[K] extends (p: infer P) => infer R ? (p: P) => R | Promise<R> : never };

/** Everything the agent may ask for. Steps that need my approval ask for it here, never in the agent. */
export function agentCalls(control: Control, links: Links, gmail: Gmail, patterns: Patterns): Handlers {
  const desktop = () => {
    const link = links.desktop();
    if (!link) throw new ShownError("Nobody is signed in to Windows, so this cannot be done until you sign in");
    return link;
  };
  const runner = (internet: boolean) => {
    const link = links.runner(internet);
    if (!link) throw new ShownError(`The part that runs code${internet ? " with internet access" : ""} is not running`);
    return link;
  };
  const jobFolder = (requestId: string, folder: string) => inside(folder, join(control.folders.jobs, requestId), "job folder");
  const limits = () => ({ minutes: control.config.runner.minutes, memoryGB: control.config.runner.memoryGB, diskGB: control.config.runner.diskGB });

  /** Runs a step that must not be repeated after a crash, and says so if its outcome is unknown. */
  async function change<T>(requestId: string, what: string, step: () => Promise<T>): Promise<T> {
    control.markChanging(requestId);
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof ShownError) && /connection closed/i.test((error as Error).message)) {
        control.recordChange(requestId, `${what}: unknown, because the connection was lost. Please check`);
      }
      throw error;
    }
  }

  async function webAllowed(requestId: string, what: string) {
    if (!control.request(requestId)?.private_read) return { approved: true, comment: null };
    return control.approve(requestId, async () => ({
      action: { kind: "web", what },
      text: `Use the web: ${what}\nThis request has already read your files or emails, so check that nothing private is in that text.`,
    }));
  }

  const calls: Async<AgentCalls> = {
    intent: ({ requestId, tool, target, detail }) => control.intent(requestId, tool, target, detail),
    blocked: ({ requestId, tool, target, reason }) => control.log.write({ requestId, event: "blocked", tool, target, detail: { reason } }),
    result: ({ requestId, tool, target, ok, detail }) => control.log.write({ requestId, event: ok ? "result" : "error", tool, target, detail }),
    privateRead: ({ requestId }) => control.markPrivate(requestId),
    webAllowed: ({ requestId, what }) => webAllowed(requestId, what),

    say: ({ requestId, text }) => void control.messages.add(requestId, text),
    ask: async ({ requestId, question, options }) => ({ answer: await control.ask(requestId, question, options) }),
    sendFile({ requestId, outboxFile, sha256: hash, name, caption }) {
      const path = inside(outboxFile, control.folders.outbox, "outbox");
      // Each file has a folder of its own there, which is deleted after sending
      if (dirname(dirname(path)) !== realPath(control.folders.outbox)) throw new Error("Refused: not in a folder of its own");
      const send = (as: "document" | "photo", text: string) =>
        control.messages.add(requestId, text, { file: { path, sha256: hash, name: basename(name), as } satisfies Outgoing["file"] });
      send("document", caption ?? name);
      control.log.write({ requestId, event: "result", tool: "send_file", target: name, detail: { sha256: hash } });
      if (PHOTO_TYPES.has(extname(name).toLowerCase())) send("photo", "Preview");
    },

    status: () => desktop().status(),
    openItem: ({ requestId, app, path }) => change(requestId, `opening ${app ?? basename(path ?? "")}`, async () => {
      const result = await desktop().open({ app, path });
      if (result.opened) control.recordChange(requestId, `opened ${app ?? basename(path ?? "")}`);
      return result;
    }),
    closeApp: ({ requestId, app }) => change(requestId, `closing ${app}`, async () => {
      const result = await desktop().close({ app });
      if (result.closed) control.recordChange(requestId, `closed ${app}`);
      return result;
    }),

    async replaceFile({ requestId, original, originalSha256, replica, summary }) {
      const source = jobFolder(requestId, replica);
      let replicaSha256 = "";
      const answer = await control.approve(requestId, async () => {
        replicaSha256 = await hashFile(source);
        // What I approve must be the exact copy I was sent, not one made afterwards (SR-10)
        if (!control.messages.fileWasSent(requestId, replicaSha256)) throw new ShownError("The edited copy must be sent to me before I can approve it");
        return {
          action: { kind: "replace", original, originalSha256, replicaSha256 },
          text: `Replace: ${showPath(control, original)}\nChange: ${summary}\nThe edited copy is attached above. The original will be kept for ${control.config.backupDays} days.`,
        };
      });
      if (!answer.approved) return { ...answer, message: "Not approved. The original is unchanged." };
      const result = await change(requestId, `replacing ${basename(original)}`, () => desktop().replace({ original, originalSha256, replica: source, replicaSha256 }));
      if (result.done) control.recordChange(requestId, `replaced ${showPath(control, original)} ("undo" restores it)`);
      return { ...answer, approved: result.done, message: result.message };
    },
    async saveNewFile({ requestId, source, target }) {
      const file = jobFolder(requestId, source);
      let hash = "";
      const answer = await control.approve(requestId, async () => {
        hash = await hashFile(file);
        return { action: { kind: "save", target, hash }, text: `Save a new file: ${showPath(control, target)}` };
      });
      if (!answer.approved) return { ...answer, message: "Not approved. Nothing was saved." };
      const result = await change(requestId, `saving ${basename(target)}`, () => desktop().saveNew({ source: file, sha256: hash, target }));
      if (result.done) control.recordChange(requestId, `saved ${showPath(control, target)}`);
      return { ...answer, approved: result.done, message: result.message };
    },
    async saveOutput({ requestId, source, name }) {
      const file = jobFolder(requestId, source);
      const hash = await hashFile(file);
      const type = extname(name);
      const stem = basename(name, type);
      for (let copy = 1; copy <= 50; copy++) {
        const target = join(control.config.outputFolder, `${stem}${copy > 1 ? ` (${copy})` : ""}${type}`);
        const result = await change(requestId, `saving ${name}`, () => desktop().saveNew({ source: file, sha256: hash, target }));
        if (result.done) {
          control.recordChange(requestId, `saved ${showPath(control, target)}`);
          return { path: target };
        }
        if (!/exist/i.test(result.message)) throw new ShownError(result.message);
      }
      throw new ShownError(`There are already 50 files called ${name} in the Agent Output folder`);
    },

    async runCode({ requestId, folder, internet = false, reason = "" }) {
      const job = jobFolder(requestId, folder);
      if (internet) {
        const answer = await control.approve(requestId, async () => {
          const code = readFileSync(join(job, "main.py"), "utf8");
          const input = JSON.parse(readFileSync(join(job, "input.json"), "utf8")) as { inputs?: unknown; files?: Record<string, string[]> };
          const files = Object.values(input.files ?? {}).flat().map((file) => basename(file));
          const sites = [...new Set(`${code}\n${JSON.stringify(input.inputs ?? {})}`.match(/https?:\/\/[^\s"'<>\\)]+/g) ?? [])].slice(0, 8);
          return {
            action: { kind: "internet code", code: sha256(code), input: sha256(JSON.stringify(input)), files: await hashFolder(join(job, "in")).catch(() => "none") },
            text: `Run new code with internet access\nWhy: ${shorten(reason, 300)}\nAddresses it names: ${sites.join(", ") || "none"}\nFiles it can read: ${files.join(", ") || "none"}`,
          };
        });
        if (!answer.approved) return { ...failed("The internet access was not approved"), ...answer };
        control.markChanging(requestId);
      }
      const result = await runner(internet).run({ jobId: requestId, folder: job, internet, ...limits() });
      return { ...result, approved: true, comment: null };
    },
    async addPackage({ requestId, folder, name, version, reason }) {
      const job = jobFolder(requestId, folder);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || !/^\d[\w.]*$/.test(version)) throw new ShownError("A package needs a plain name and an exact version");
      const answer = await control.approve(requestId, async () => ({
        action: { kind: "package", name, version },
        text: `Install the Python package: ${name}, version ${version}\nWhy: ${shorten(reason, 300)}\nIt is used only for this task or the tool made from it. Check the spelling of the name.`,
      }));
      if (!answer.approved) return { ...answer, message: "Not approved. Nothing was installed." };
      const result = await runner(true).addPackage({ jobId: requestId, folder: job, name, version });
      return { ...answer, approved: result.ok, message: result.message };
    },
    async download({ requestId, url, folder }) {
      const job = jobFolder(requestId, folder);
      const answer = await webAllowed(requestId, `download ${url}`);
      if (!answer.approved) return failed(`The download was not approved${answer.comment ? `: ${answer.comment}` : ""}`);
      return runner(true).download({ jobId: requestId, folder: job, url });
    },

    findTools: ({ query }) => control.tools.find(query),
    toolFolder({ name }) {
      const { version } = control.tools.usable(name);
      return { folder: control.tools.folder(name, version), version };
    },
    async runTool({ requestId, name, folder }) {
      const job = jobFolder(requestId, folder);
      const tool = control.tools.usable(name);
      const files = control.tools.folder(name, tool.version);
      if ((await hashFolder(files).catch(() => "")) !== tool.files_hash) {
        control.log.write({ requestId, event: "blocked", tool: name, detail: { reason: "its files are not the ones you approved" } });
        throw new ShownError(`The tool ${name} was not run, because its files are not the ones you approved`);
      }
      const { internet } = control.tools.summary(tool);
      if (internet) {
        const answer = await webAllowed(requestId, `run the tool ${name}, which uses the internet`);
        if (!answer.approved) return { ...failed("The internet access was not approved"), ...answer };
      }
      const result = await runner(internet).run({ jobId: requestId, folder: job, internet, ...limits(), toolFolder: files, toolHash: tool.files_hash });
      control.tools.recordRun(name, tool.version, result.ok);
      return { ...result, approved: true, comment: null };
    },
    async saveTool({ requestId, folder, replaces }) {
      const staged = await control.tools.stage(jobFolder(requestId, folder));
      const { name, description, internet } = staged.manifest;
      try {
        const existing = control.tools.current(name);
        if (existing && replaces !== name) throw new ShownError(`A tool called ${name} already exists. Extend it, or use another name.`);
        if (replaces && !existing) throw new ShownError(`There is no saved tool called ${replaces}`);
        const answer = await control.approve(requestId, async () => ({
          action: { kind: "tool", name, version: staged.version, hash: await hashFolder(staged.folder) },
          text: `${existing ? `Replace the tool ${name} (version ${existing.version}) with a new version` : `Save this as a tool, so it is faster next time: ${name}`}\nWhat it does: ${description}\nUses the internet: ${internet ? "yes" : "no"}${existing ? "\nThe old version is kept." : ""}`,
        }));
        if (answer.approved) {
          control.markChanging(requestId);
          control.tools.approve(staged);
          control.recordChange(requestId, `saved the tool ${name}, version ${staged.version}`);
        }
        return { ...answer, name, version: staged.version };
      } finally {
        control.tools.discard(staged);
      }
    },

    emailAccounts: () => gmail.accounts(),
    findSentEmails({ requestId, account, query }) {
      control.markPrivate(requestId);
      return gmail.findSent(account, query);
    },
    getPattern({ requestId, account, kind }) {
      control.markPrivate(requestId); // the notes come from my emails
      return { pattern: patterns.get(account, kind), otherKinds: patterns.kinds(account) };
    },
    savePattern: ({ account, kind, notes }) => patterns.save(account, kind, notes),
    createDraft: ({ requestId, account, to, subject, body, kind }) => change(requestId, `creating a draft in ${account}`, async () => {
      const draft = await gmail.createDraft({ account, to, subject, body });
      const uses = kind ? patterns.countUse(account, kind) : 0;
      control.recordChange(requestId, `created the draft "${shorten(draft.subject, 80)}" in ${account} [${draft.draftId}]`);
      control.messages.add(requestId, showDraft("Draft saved, not sent", draft));
      return { ...draft, uses };
    }),
    updateDraft: ({ requestId, draftId, to, subject, body }) => change(requestId, "updating a draft", async () => {
      const draft = await gmail.updateDraft({ draftId, to, subject, body });
      control.recordChange(requestId, `updated the draft "${shorten(draft.subject, 80)}" in ${draft.account} [${draft.draftId}]`);
      control.messages.add(requestId, showDraft("Draft updated, not sent", draft));
      return draft;
    }),

    readLog({ requestId, from, to }) {
      const [start, end] = [new Date(from), new Date(to)];
      control.markPrivate(requestId);
      if (Number.isNaN(+start) || Number.isNaN(+end) || start >= end) throw new ShownError("The period is not clear");
      return control.log.report(start, end);
    },
  };
  return calls as Handlers;
}

const failed = (problem: string): JobResult => ({ ok: false, text: "", outputs: [], problem });

const showDraft = (title: string, { account, to, subject, body }: Draft) =>
  `${title}\nAccount: ${account}\nTo: ${to || "[address?]"}\nSubject: ${subject}\n\n${body}\n\nReply to this message to change it.`;

function inside(path: string, folder: string, name: string): string {
  const real = realPath(path);
  if (!isInside(real, realPath(folder))) throw new Error(`Refused: not in the ${name}`);
  return real;
}

/** A short path for messages, starting at the allowed folder instead of the drive. */
function showPath(control: Control, path: string): string {
  const root = [...control.config.allowedRoots, control.config.outputFolder].find((folder) => isInside(path, folder));
  return root ? join(basename(root), path.slice(root.length)) : path;
}
