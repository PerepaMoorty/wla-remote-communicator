import { join } from "node:path";

/** Where runtime data lives. Tests and development set WLA_DATA to use another folder. */
export function dataFolders(root = process.env.WLA_DATA ?? "C:\\ProgramData\\WhatsAppLaptopAgent") {
  return {
    root,
    config: join(root, "config", "config.json"),
    keys: join(root, "keys"), // one connection key per process, readable by that process and control
    bridge: join(root, "bridge"),
    control: join(root, "control"),
    tools: join(root, "tools"),
    agent: join(root, "agent"),
    jobs: join(root, "jobs"),
    backups: join(root, "backups"),
    outbox: join(root, "outbox"),
    packages: join(root, "packages"), // checked base Python packages for the runner
  };
}

export type Folders = ReturnType<typeof dataFolders>;
