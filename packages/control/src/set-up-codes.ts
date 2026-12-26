// Run by me at the laptop, as control's account: node packages/control/src/set-up-codes.ts
// Connects my authenticator app. Run it again for a new phone, or to unlock codes after too many wrong ones.
import { createInterface } from "node:readline/promises";
import { dataFolders, openVault } from "@wla/shared";
import { ApprovalCodes } from "./approval-codes.ts";

const { control } = dataFolders();
const prompt = createInterface({ input: process.stdin, output: process.stdout });
const saved = await new ApprovalCodes(control, openVault(control)).setUp((secret) => {
  console.log(`In your authenticator app, choose "Enter a setup key".
  Name: Laptop agent
  Key:  ${secret.match(/.{4}/g)!.join(" ")}
  Type: time-based
Do not photograph or save this key anywhere else.`);
  return prompt.question("Then type the 6-digit code that the app shows, and press Enter: ");
});
prompt.close();
console.log(saved ? "Saved. Codes from this app are accepted from now on." : "That code does not fit, so nothing was saved. Check that the laptop and the phone show the same time, then run this again. Delete the entry in the app first.");
process.exitCode = saved ? 0 : 1;
