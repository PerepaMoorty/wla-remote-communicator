// Run once as the agent's account: node packages/agent/src/save-token.ts
// Paste the token that "claude setup-token" printed. It is stored encrypted for this Windows account only.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { dataFolders, openVault } from "@wla/shared";

const folder = dataFolders().agent;
const prompt = createInterface({ input: process.stdin, output: process.stdout });
const token = (await prompt.question("Token: ")).trim();
prompt.close();
if (!/^sk-ant-oat[\w-]+$/.test(token)) throw new Error("This does not look like a token from claude setup-token");
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, "claude-token"), openVault(folder).encrypt(Buffer.from(token)));
console.log("Saved.");
