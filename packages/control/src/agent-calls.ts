import { basename, dirname, extname, join, relative } from "node:path";
import {
  hashFile, hashFolder, isInside, isRunnableType, realPath, sha256, ShownError,
  type AgentCalls, type Draft, type EmailSample, type Handlers, type JobResult, type Outgoing,
} from "@wla/shared";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Control, Links } from "./control.ts";
import { oneLine, shorten } from "./log.ts";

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

// These change nothing and reveal nothing private, or are the agent's own notes for the log
const NOT_RECORDED = new Set(["intent", "blocked", "result", "privateRead", "status", "findTools", "toolFolder", "savedCommands", "emailAccounts"]);
// The agent may report how something ended after its request was cancelled
const AFTERWARDS = new Set(["blocked", "result"]);
const LONG_FIELDS = new Set(["requestId", "text", "question", "body", "notes", "summary", "reason", "options", "code", "description"]);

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
      text: `Use the web: ${oneLine(what)}\n${PRIVATE_WARNING}`,
    }));
  }

  /** What a program with internet access gets to see, as it really is in its folder. */
  async function jobContents(requestId: string, job: string) {
    const { inputs = {} } = JSON.parse(readFileSync(join(job, "input.json"), "utf8")) as { inputs?: unknown };
    const files = readdirSync(job, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(job, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
      .filter((name) => !["main.py", "input.json"].includes(name) && !/^(out|tmp|packages)\//.test(name));
    if (files.length) control.markPrivate(requestId);
    const given = oneLine(JSON.stringify(inputs));
    const extra = packageNames(job);
    return {
      hash: await hashFolder(job, ["out", "tmp"]),
      inputs: JSON.stringify(inputs),
      text: `Files it can read: ${files.map((name) => oneLine(name.replace(/^in\//, ""))).join(", ") || "none"}\nInputs: ${given === "{}" ? "none" : given}` +
        (extra.length ? `\nExtra packages: ${extra.join(", ")}` : "") +
        (control.request(requestId)?.private_read ? `\n${PRIVATE_WARNING}` : ""),
    };
  }

  const calls: Async<AgentCalls> = {
    // Rows that the agent writes about itself always say so
    intent: ({ requestId, tool, target, detail }) => control.intent(requestId, tool, target, { ...(detail as object), by: "agent" }),
    blocked: ({ requestId, tool, target, reason }) => control.log.write({ requestId, event: "blocked", tool, target, detail: { reason, by: "agent" } }),
    result: ({ requestId, tool, target, ok, detail }) => control.log.write({ requestId, event: ok ? "result" : "error", tool, target, detail: { ...(detail as object), by: "agent" } }),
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
      if (PHOTO_TYPES.has(extname(name).toLowerCase())) send("photo", "Preview");
    },

    status: () => desktop().status(),
    async openItem({ requestId, app, path }) {
      // Office and PDF files can load things from a website when they are opened, and so send out text the agent put in them
      if (path && control.madeByAgent(realPath(path))) {
        const answer = await control.approve(requestId, async () => ({
          action: { kind: "open", path, hash: await hashFile(path) },
          text: `Open a file that I made or changed: ${showPath(control, path)}\nSome files contact websites when they are opened.`,
        }));
        if (!answer.approved) return { opened: false, message: `The owner did not approve opening it${answer.comment ? ` and wrote: ${answer.comment}` : ""}.` };
      }
      return change(requestId, `opening ${app ?? basename(path ?? "")}`, async () => {
        const result = await desktop().open({ app, path });
        if (result.opened) control.recordChange(requestId, `opened ${app ?? basename(path ?? "")}`);
        return result;
      });
    },
    closeApp: ({ requestId, app }) => change(requestId, `closing ${app}`, async () => {
      const result = await desktop().close({ app });
      if (result.closed) control.recordChange(requestId, `closed ${app}`);
      return result;
    }),

    async replaceFile({ requestId, original, originalSha256, replica, summary }) {
      const source = jobFolder(requestId, replica);
      if (isRunnableType(original)) throw new ShownError("Programs and scripts are never changed");
      let replicaSha256 = "";
      const answer = await control.approve(requestId, async () => {
        replicaSha256 = await hashFile(source);
        // What I approve must be the exact copy I was sent, not one made afterwards (SR-10)
        if (!control.messages.fileWasSent(requestId, replicaSha256)) throw new ShownError("The edited copy must be sent to me before I can approve it");
        return {
          action: { kind: "replace", original, originalSha256, replicaSha256 },
          text: `Replace: ${showPath(control, original)}\nChange: ${shorten(oneLine(summary), 600)}\nThe edited copy is attached above. The original will be kept for ${control.config.backupDays} days.`,
        };
      });
      if (!answer.approved) return { ...answer, message: "Not approved. The original is unchanged." };
      const result = await change(requestId, `replacing ${basename(original)}`, () => desktop().replace({ original, originalSha256, replica: source, replicaSha256 }));
      if (result.done) control.rememberFile(original);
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
      if (result.done) control.rememberFile(target);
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
          control.rememberFile(target);
          control.recordChange(requestId, `saved ${showPath(control, target)}`);
          return { path: target };
        }
        if (!/exist/i.test(result.message)) throw new ShownError(result.message);
      }
      throw new ShownError(`There are already 50 files called ${name} in the Agent Output folder`);
    },

    async runCode({ requestId, folder, internet = false, reason = "" }) {
      const job = jobFolder(requestId, folder);
      let jobHash: string | undefined;
      if (internet) {
        const answer = await control.approve(requestId, async () => {
          const code = readFileSync(join(job, "main.py"), "utf8");
          const { hash, inputs, text } = await jobContents(requestId, job);
          const sites = [...new Set(`${code}\n${inputs}`.match(/https?:\/\/[^\s"'<>\\)]+/g) ?? [])];
          jobHash = hash;
          return {
            action: { kind: "internet code", hash },
            text: `Run new code with internet access\nWhy: ${shorten(oneLine(reason), 300)}\nAddresses it names: ${sites.slice(0, 8).map((site) => shorten(oneLine(site), 100)).join(", ") || "none"}${sites.length > 8 ? ` and ${sites.length - 8} more` : ""}\n${text}`,
          };
        });
        if (!answer.approved) return { ...failed("The internet access was not approved"), ...answer };
        control.markChanging(requestId);
      }
      const result = await runner(internet).run({ jobId: requestId, folder: job, internet, ...limits(), jobHash });
      return { ...result, approved: true, comment: null };
    },
    async addPackage({ requestId, folder, name, version, reason }) {
      const job = jobFolder(requestId, folder);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || !/^\d[\w.]*$/.test(version)) throw new ShownError("A package needs a plain name and an exact version");
      const answer = await control.approve(requestId, async () => ({
        action: { kind: "package", name, version },
        text: `Install the Python package: ${name}, version ${version}\nWhy: ${shorten(oneLine(reason), 300)}\nIt is used only for this task or the tool made from it. Check the spelling of the name.`,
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
      let jobHash: string | undefined;
      if (internet) {
        jobHash = (await jobContents(requestId, job)).hash;
        if (control.request(requestId)!.private_read) {
          const answer = await control.approve(requestId, async () => {
            const { hash, text } = await jobContents(requestId, job);
            jobHash = hash;
            return { action: { kind: "internet tool", name, version: tool.version, hash }, text: `Run the saved tool ${name}, which uses the internet\n${text}` };
          });
          if (!answer.approved) return { ...failed("The internet access was not approved"), ...answer };
        }
      }
      const result = await runner(internet).run({ jobId: requestId, folder: job, internet, ...limits(), toolFolder: files, toolHash: tool.files_hash, jobHash });
      control.tools.recordRun(name, tool.version, result.ok);
      return { ...result, approved: true, comment: null };
    },
    async saveTool({ requestId, folder, replaces }) {
      const staged = await control.tools.stage(jobFolder(requestId, folder));
      const { name, description, internet, inputs } = staged.manifest;
      const packages = packageNames(staged.folder);
      try {
        const existing = control.tools.current(name);
        if (existing && replaces !== name) throw new ShownError(`A tool called ${name} already exists. Extend it, or use another name.`);
        if (replaces && !existing) throw new ShownError(`There is no saved tool called ${replaces}`);
        const answer = await control.approve(requestId, async () => ({
          action: { kind: "tool", name, version: staged.version, hash: await hashFolder(staged.folder) },
          text: `${existing ? `Replace the tool ${name} (version ${existing.version}) with a new version` : `Save this as a tool, so it is faster next time: ${name}`}\nWhat it does: ${oneLine(description)}\nIt asks for: ${Object.entries(inputs).map(([input, { description: about }]) => oneLine(`${input}${about ? ` (${about})` : ""}`)).join("; ") || "nothing"}\n${packages.length ? `Extra packages: ${packages.join(", ")}\n` : ""}Uses the internet: ${internet ? "yes" : "no"}${existing ? "\nThe old version is kept." : ""}`,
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

    savedCommands: () => control.commands.list(),
    async saveCommand({ requestId, name, description, lasting, code }) {
      const command = { name, description, lasting, code };
      const problem = control.commands.problem(command) ?? (await desktop().checkCommand({ code })).problem;
      if (problem) throw new ShownError(`The command was not accepted: ${problem}`);
      let replaces = false;
      const answer = await control.approve(requestId, async () => ({
        action: { kind: "command", ...command, replaces: (replaces = control.commands.exists(name)) },
        text: `${replaces ? "Replace" : "Add"} the command: ${name}\nWhat it should do: ${description}\nHow long: ${lasting ? "until you send off, use the laptop or close the lid" : "it runs once"}\nIts whole script:\n\`\`\`${code}\`\`\``,
      }), true);
      if (!answer.approved) return { ...answer, message: "Not approved. Nothing was saved." };
      control.markChanging(requestId);
      control.commands.save(command);
      control.recordChange(requestId, `${replaces ? "replaced" : "added"} the command ${name}`);
      return { ...answer, message: `Saved. The owner uses it by sending "${control.config.marker} ${name}"${lasting ? ` and ends it with "${control.config.marker} off"` : ""}.` };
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
      control.markPrivate(requestId); // the address may be looked up in my sent mail
      const draft = await gmail.createDraft({ account, to, subject, body });
      const uses = kind ? patterns.countUse(account, kind) : 0;
      control.recordChange(requestId, `created the draft "${shorten(draft.subject, 80)}" in ${account} [${draft.draftId}]`);
      control.messages.add(requestId, showDraft("Draft saved, not sent", draft));
      return { ...draft, uses };
    }),
    updateDraft: ({ requestId, draftId, to, subject, body }) => change(requestId, "updating a draft", async () => {
      control.markPrivate(requestId); // the draft can hold text that I added in Gmail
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

  // Whatever the agent says about itself, control checks that the request is running and records the call first (SR-09, AR-03)
  return Object.fromEntries(Object.entries(calls).map(([method, call]) => [method, async (params: any) => {
    if (!NOT_RECORDED.has(method)) {
      const shown = Object.fromEntries(Object.entries(params ?? {}).filter(([key]) => !LONG_FIELDS.has(key)));
      await control.carryOut(params?.requestId, method, shorten(JSON.stringify(shown), 500));
    } else if (params?.requestId !== undefined && !AFTERWARDS.has(method)) control.checkRunning(params.requestId);
    return (call as (params: unknown) => unknown)(params);
  }]));
}

const PRIVATE_WARNING = "This request has already read your files or emails, so check that nothing private is in that text.";

/** "name-version" of each package that was added to a job or tool. */
const packageNames = (folder: string) =>
  existsSync(join(folder, "packages")) ? readdirSync(join(folder, "packages")).filter((entry) => entry.endsWith(".dist-info")).map((entry) => oneLine(entry.slice(0, -10))) : [];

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
  return oneLine(root ? join(basename(root), path.slice(root.length)) : path);
}
