// Tries requests by hand against the whole system with stand-ins for WhatsApp and Gmail:
// node tests/requests/try.ts "find the Flint contract" "yes:convert the agenda to PDF"
// "yes:" in front of a request approves everything it asks; otherwise the answer is "1" for choices and "no" for approvals.
import { startWorld } from "./world.ts";

const cleanUp: (() => unknown)[] = [];
const world = await startWorld({ after: (step) => void cleanUp.push(step as () => unknown) }, { verbose: process.env.VERBOSE === "1" });
try {
  for (const argument of process.argv.slice(2)) {
    const approve = argument.startsWith("yes:");
    const text = argument.replace(/^yes:/, "");
    const start = Date.now();
    const result = await world.ask(text, (message) => (message.text!.includes("yes or no") ? (approve ? "yes" : "no") : "1"));
    console.log(`\n=== ${text}\n${result.text}\n--- ${result.row.state}, ${result.row.route}, ${result.row.tokens_used} tokens, ${((Date.now() - start) / 1000).toFixed(1)} s`);
    for (const step of result.steps.filter(({ event }) => ["intent", "blocked", "error"].includes(event))) console.log(`    ${step.event} ${step.tool}: ${step.target?.slice(0, 150)} ${step.event === "intent" ? "" : step.detail}`);
    if (result.files.length) console.log("    files:", result.files.map(({ name, as }) => `${name} (${as})`).join(", "));
  }
} finally {
  for (const step of cleanUp) await step();
}
process.exit(0);
