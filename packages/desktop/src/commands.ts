import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { CommandEnd, Folders } from "@wla/shared";
import type { AsyncDesktop } from "./windows.ts";

const PROGRAM_PYTHON = join(process.env.ProgramFiles ?? "C:\\Program Files", "Python314", "python.exe");
const HELPER = join(import.meta.dirname, "command_helper.py");
const GRACE_SECONDS = 3;
const ASK_MS = 10_000;
const END_MS = 5_000;
const START_MS = 45_000; // longer than the 30 seconds that a command that runs once may take

type Event = { event: "running" } | { event: "close"; app: string } | { event: "ended"; reason: CommandEnd; detail: string | null };

/** Runs saved commands. command_helper.py closes the script in and ends it; this only starts the helper and listens. */
export function commandHandlers(p: {
  folders: Pick<Folders, "backups">;
  close: AsyncDesktop["close"];
  onEnded: (end: { name: string; reason: CommandEnd; detail: string | null }) => void;
  grace?: number;
  endMs?: number;
  startMs?: number;
}) {
  const record = join(p.folders.backups, "command-volume.json");
  let lasting: { name: string; end: () => void; ended: Promise<void> } | null = null;

  const startHelper = () => {
    const child = spawn(PROGRAM_PYTHON, ["-I", "-S", HELPER], { windowsHide: true });
    child.stdin.on("error", () => {}); // it ended already; "close" says so
    child.stderr.setEncoding("utf8").on("data", (text: string) => console.error(text));
    return child;
  };
  /** Gives the helper one job and returns what it answers. */
  const ask = (request: object) => new Promise<string>((resolve, reject) => {
    const child = startHelper();
    let answer = "";
    const timer = setTimeout(() => child.kill(), ASK_MS);
    child.stdout.setEncoding("utf8").on("data", (text: string) => (answer += text));
    child.on("error", reject);
    child.on("close", () => (clearTimeout(timer), resolve(answer)));
    child.stdin.end(JSON.stringify(request) + "\n");
  });
  /** Puts back what a command changed if its helper could not, because it or the laptop crashed. */
  const restore = async () => void (existsSync(record) && (await ask({ restore: true, record })));

  const handlers: Pick<AsyncDesktop, "checkCommand" | "startCommand" | "endCommand" | "runningCommand"> = {
    checkCommand: async ({ code }) => JSON.parse(await ask({ check: code })),

    async startCommand({ name, code, lasting: lasts }) {
      if (lasts && lasting) return { started: false, on: false, message: `${lasting.name} is still on. Send "off" first.` };
      const child = startHelper();
      return new Promise((resolve) => {
        let end: Extract<Event, { event: "ended" }> | null = null;
        let running = false;
        const { promise: ended, resolve: hasEnded } = Promise.withResolvers<void>();
        const mine = { name, ended, end: () => {
          child.stdin.end();
          setTimeout(() => child.kill(), p.endMs ?? END_MS).unref(); // if the helper hangs; Windows then ends the script
        } };
        if (lasts) lasting = mine;
        const hangs = setTimeout(() => child.kill(), p.startMs ?? START_MS); // no other request runs until this one answers
        const closes: ReturnType<AsyncDesktop["close"]>[] = [];

        createInterface(child.stdout).on("line", (line) => {
          let event: Event;
          try {
            event = JSON.parse(line);
          } catch {
            return void child.kill(); // not from the helper as I know it
          }
          if (event.event === "ended") end = event;
          else if (event.event === "close") closes.push(p.close({ app: event.app }).catch(() => ({ closed: false, message: "The application could not be closed." })));
          else {
            running = true;
            clearTimeout(hangs);
            resolve({ started: true, on: true, message: `${name} is on.` });
          }
        });
        child.on("error", () => {}); // "close" follows
        child.on("close", async () => {
          clearTimeout(hangs);
          if (!end) await restore().catch(() => {}); // the helper itself was ended; Windows ended the script with it
          const { reason, detail } = end ?? { reason: "failed" as const, detail: "it was ended from outside" };
          if (lasting === mine) lasting = null;
          hasEnded();
          if (running) return p.onEnded({ name, reason, detail });
          const good = reason === "finished";
          const open = (await Promise.all(closes)).filter(({ closed }) => !closed).map(({ message }) => ` ${message}`).join("");
          resolve({ started: good, on: false, message: good ? `${name} is done.${open}` : `${name} did not run: ${detail ?? WHY[reason]}.` });
        });
        // stdin stays open: when it closes, because of "off" or because this process died, the command ends
        child.stdin.write(JSON.stringify({ code, lasting: lasts, record, grace: p.grace ?? GRACE_SECONDS }) + "\n");
      });
    },

    async endCommand() {
      const current = lasting;
      current?.end();
      await current?.ended;
      return { ended: current?.name ?? null };
    },
    runningCommand: async () => ({ name: lasting?.name ?? null }),
  };
  return { handlers, restore };
}

const WHY: Record<CommandEnd, string> = {
  off: "it was switched off", used: "the laptop is being used", lid: "the lid is closed",
  time: "it took too long", finished: "it finished", failed: "it stopped",
};
