import type { LaptopStatus } from "@wla/shared";

export type Command =
  | { name: "help" | "status" | "stop" | "tools" | "tool report" | "undo" | "off" | "commands" }
  | { name: "run"; command: string }
  | { name: "command"; action: "describe" | "disable" | "restore" | "remove"; command: string }
  | { name: "log"; period: string }
  | { name: "tool"; action: "describe" | "disable" | "restore" | "previous"; tool: string };

/** Recognises the exact commands that run without Claude. Anything else returns null and goes to the agent. */
export function readCommand(text: string): Command | null {
  const words = text.toLowerCase().replace(/[.!?\s]+$/, "").replace(/\s+/g, " ").trim();
  if (words === "" || words === "help") return { name: "help" };
  if (/^(?:please )?stop(?: now| everything| all)?$/.test(words)) return { name: "stop" };
  if (/^(?:laptop |system )?status$/.test(words)) return { name: "status" };
  if (/^(?:show |list )?(?:me )?(?:my |the |saved )?(?:saved )?tools$/.test(words)) return { name: "tools" };
  if (/^(?:show )?(?:my )?tools? report$/.test(words)) return { name: "tool report" };
  if (words === "undo") return { name: "undo" };
  if (/^(?:turn |switch )?(?:it )?off$/.test(words)) return { name: "off" };
  if (/^(?:show |list )?(?:me )?(?:my |the )?(?:saved )?commands$/.test(words)) return { name: "commands" };
  const saved = /^(describe|disable|restore|enable|remove|delete)(?: the)? command ([a-z0-9][a-z0-9 -]*)$/.exec(words);
  if (saved) {
    const action = ({ enable: "restore", delete: "remove" } as Record<string, string>)[saved[1]!] ?? saved[1]!;
    return { name: "command", action: action as "describe", command: saved[2]!.replaceAll(" ", "-") };
  }
  const log = /^what (?:did|have) you (?:do|done)(?: (.+))?$/.exec(words) ?? /^(?:show )?(?:the |my )?log(?: (?:for )?(.+))?$/.exec(words);
  if (log) return { name: "log", period: log[1] ?? "today" };
  const tool = /^(describe|disable|restore|enable)(?: the)? tool ([a-z0-9][a-z0-9-]*)$/.exec(words);
  if (tool) return { name: "tool", action: tool[1] === "enable" ? "restore" : (tool[1] as "describe"), tool: tool[2]! };
  const previous = /^(?:restore|use) (?:the )?(?:previous|old) version of(?: the)?(?: tool)? ([a-z0-9][a-z0-9-]*)$/.exec(words);
  return previous ? { name: "tool", action: "previous", tool: previous[1]! } : null;
}

export const help = (marker: string) => `Send a request like these:
${marker} status
${marker} send the invoice PDF that mentions "Flint"
${marker} draft a mail from work to Ravi saying the session moves to Friday
${marker} convert the agenda Word file to PDF
${marker} what did you do today?
${marker} show my tools
${marker} show my commands
${marker} off (ends the command that is on)
${marker} undo (restores the last file I replaced)
${marker} stop (halts everything until you restart me at the laptop)
Or send a voice note that begins with "agent".`;

export function showStatus(status: LaptopStatus): string {
  const lines = [
    `CPU ${Math.round(status.cpuPercent)}%`,
    `Memory ${status.memory.usedGB.toFixed(1)} of ${status.memory.totalGB.toFixed(1)} GB used`,
    ...status.disks.map((disk) => `Disk ${disk.drive} ${Math.round(disk.freeGB)} of ${Math.round(disk.totalGB)} GB free`),
    status.battery ? `Battery ${status.battery.percent}%${status.battery.charging ? ", charging" : ""}` : "Battery: none found",
    `Open: ${status.apps.length ? status.apps.join(", ") : "no applications"}`,
  ];
  return lines.join("\n");
}
