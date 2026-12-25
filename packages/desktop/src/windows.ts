import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { basename, join, parse } from "node:path";
import { isRunnableType, isWebPageType, pathRules, type Config, type DesktopHandlers } from "@wla/shared";

/** The desktop commands as they are written here: all of them take time. */
export type AsyncDesktop = {
  [Name in keyof DesktopHandlers]: (...p: Parameters<DesktopHandlers[Name]>) => Promise<ReturnType<DesktopHandlers[Name]>>;
};

const PYTHON = join(process.env.ProgramFiles ?? "C:\\Program Files", "Python314", "python.exe");
const HELPER = join(import.meta.dirname, "windows_helper.py");
const HELPER_TIMEOUT_MS = 40_000; // opening and closing each wait up to 10 seconds inside the helper

/** Runs a program without a shell. The input goes in as JSON on stdin, so nothing in it can become a command. */
function runWithJson(program: string, args: string[], input: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { windowsHide: true, timeout: HELPER_TIMEOUT_MS });
    let output = "";
    let problem = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
    child.stderr.setEncoding("utf8").on("data", (text: string) => (problem += text));
    child.stdin.on("error", () => {}); // the exit code below reports a helper that ended early
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(output);
      console.error(problem);
      reject(new Error("The Windows helper failed"));
    });
    child.stdin.end(JSON.stringify(input));
  });
}

// -I and -S keep Python from loading code from the current folder or my user folder
const helper = async (request: { action: string; [key: string]: unknown }) =>
  JSON.parse(await runWithJson(PYTHON, ["-I", "-S", HELPER], request));

type RunningApp = { name: string; exe: string; protected: boolean };
const fileName = (path: string) => basename(path).toLowerCase();
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}+#]+/gu) ?? [];

/** Finds what a name refers to. An exact name wins; otherwise whole words must fit. More than one result means "ask". */
export function matchName<T>(wanted: string, items: T[], namesOf: (item: T) => string[]): T[] {
  const joined = words(wanted).join("");
  if (!joined) return [];
  const exact = items.filter((item) => namesOf(item).some((name) => words(name).join("") === joined));
  if (exact.length) return exact;
  // "excel" fits "Microsoft Excel" and the other way round, but "word" does not fit "WordPad"
  const fits = (short: string[], long: string[]) => short.length > 0 && short.every((word) => long.includes(word));
  return items.filter((item) => namesOf(item).some((name) => fits(words(wanted), words(name)) || fits(words(name), words(wanted))));
}

const choices = (names: string[]) => `Which one do you mean: ${names.join(", ")}?`;

export function windowsHandlers(config: Config): Pick<AsyncDesktop, "status" | "open" | "close" | "notify"> {
  const rules = pathRules(config);

  async function launch(path: string, label: string, isFile: boolean) {
    const result = await helper({ action: "open", path, isFile });
    const messages: Record<string, string> = {
      open: isFile ? `${label} is open in ${result.name}.` : `${label} is running.`,
      launched: `${label} was started.`,
      started: `${label} has started, but no window is showing yet.`,
      choosing: `Windows is asking on the laptop which application should open ${label}.`,
      dangerous: `I do not open ${label}, because this type of file can run code.`,
      failed: `Windows could not open ${label}.`,
      unknown: `Windows accepted the request, but I could not confirm that ${label} is open.`,
    };
    return { opened: ["open", "started", "launched"].includes(result.state), message: messages[result.state]! };
  }

  return {
    status: () => helper({ action: "status" }),

    async open({ app, path }) {
      if (typeof app === "string" && path === undefined) {
        const found = matchName(app, config.allowedApps, (item) => [item.name]);
        if (found.length > 1) return { opened: false, message: choices(found.map((item) => item.name)) };
        if (!found[0]) return { opened: false, message: "That application is not on the list of applications I may open." };
        return launch(found[0].path, found[0].name, false);
      }
      if (typeof path !== "string" || app !== undefined) return { opened: false, message: "Name one application or one file." };

      const checked = rules.check(path);
      if ("refused" in checked) return { opened: false, message: `I cannot open that file: ${checked.refused}.` };
      if (!statSync(checked.path, { throwIfNoEntry: false })?.isFile()) return { opened: false, message: "There is no file at that location." };
      const name = basename(checked.path);
      if (isRunnableType(path) || isRunnableType(name)) {
        return { opened: false, message: `I do not open ${name}, because this type of file can run code.` };
      }
      if (isWebPageType(path) || isWebPageType(name)) {
        return { opened: false, message: `I do not open ${name}, because a web page can send out what it contains. Open it yourself if you trust it.` };
      }
      return launch(checked.path, name, true);
    },

    async close({ app }) {
      if (typeof app !== "string") return { closed: false, message: "Name one application." };
      const running: RunningApp[] = await helper({ action: "apps" });
      const found = matchName(app, running, ({ name, exe }) => [
        name,
        parse(exe).name,
        ...config.allowedApps.filter((item) => fileName(item.path) === fileName(exe)).map((item) => item.name),
      ]);
      if (found.length > 1) return { closed: false, message: choices(found.map(({ name, exe }) => `${name} (${basename(exe)})`)) };
      if (!found[0]) return { closed: false, message: "No open application has that name." };
      const { name, exe } = found[0];
      const { state } = await helper({ action: "close", exe });
      const messages: Record<string, string> = {
        closed: `${name} is closed.`,
        background: `The window of ${name} is closed. The application is still running in the background.`,
        "still open": `${name} is still open after 10 seconds. It may have unsaved work, so I left it open.`,
        protected: `I do not close ${name}, because Windows or this agent may depend on it.`,
        refused: `Windows did not let me ask ${name} to close. It may be running as administrator.`,
      };
      return { closed: state === "closed" || state === "background", message: messages[state]! };
    },

    async notify({ title, text }) {
      await runWithJson("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", TOAST], { title: String(title), text: String(text) });
    },
  };
}

// PowerShell can reach the Windows notification centre without an extra package. The texts are set as plain
// text nodes, so they cannot add anything to the notification.
export const TOAST_APP = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
const TOAST = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$message = [Console]::In.ReadToEnd() | ConvertFrom-Json
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent('ToastText02')
$lines = $xml.GetElementsByTagName('text')
[void]$lines.Item(0).AppendChild($xml.CreateTextNode($message.title))
[void]$lines.Item(1).AppendChild($xml.CreateTextNode($message.text))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$toast.Group = 'WhatsAppLaptopAgent'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${TOAST_APP}').Show($toast)
`;
