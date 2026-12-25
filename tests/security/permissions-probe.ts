// Started as wla-agent or wla-run by permissions.test.ts. Tries things and prints what worked.
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, createKeys, loadConfig, openVault, pathRules, type Role } from "@wla/shared";

const [what, ...paths] = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as string[];
const attempt = (action: () => unknown) => {
  try {
    return action() ?? true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? (error as Error).message;
  }
};

if (what === "open") {
  console.log(JSON.stringify(paths.map((path) => ({
    read: attempt(() => (readFileSync(path), true)),
    write: attempt(() => (appendFileSync(path, ""), true)),
  }))));
}
if (what === "folder") {
  console.log(JSON.stringify(paths.map((path) => ({
    list: attempt(() => readdirSync(path)),
    create: attempt(() => (writeFileSync(join(path, "made-by-other-account.txt"), ""), true)),
  }))));
}
if (what === "rules") {
  const rules = pathRules(loadConfig(paths[0]!));
  console.log(JSON.stringify(paths.slice(1).map((path) => attempt(() => rules.check(path)))));
}
if (what === "pipe") {
  // As every process does at start: finds control's pipe, proves itself with its key, then both sides call each other
  const [keys, pipe, ...roles] = paths as [string, string, ...Role[]];
  const outcomes = [];
  for (const role of roles) {
    try {
      const connection = await connect({ role, keys, pipe, handlers: { double: (n: number) => n * 2 } });
      outcomes.push(await connection.call("whoami", {}));
      connection.close();
    } catch (error) {
      outcomes.push((error as NodeJS.ErrnoException).code ?? (error as Error).message);
    }
  }
  console.log(JSON.stringify(outcomes));
}
if (what === "stores") {
  // As control and agent do at start, in folders that exist already but whose parent is closed to them
  const [keys, vault] = paths as [string, string];
  console.log(JSON.stringify([
    attempt(() => (createKeys(keys), true)),
    attempt(() => openVault(vault).decrypt(openVault(vault).encrypt("round trip")).toString()),
  ]));
}
