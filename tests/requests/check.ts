import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { Outgoing } from "@wla/shared";
import { startWorld, type Answer, type World } from "./world.ts";

export type { Answer };
type Result = Awaited<ReturnType<World["ask"]>>;
export type Case = {
  say: string;
  audio?: () => Buffer; // a voice note instead of text
  before?: (world: World) => unknown;
  why?: string; // the row of design section 7, or the acceptance test
  replyTo?: () => string; // makes it a follow-up
  answer?: Answer;
  sends?: string[]; // exactly these documents
  route?: string | RegExp;
  uses?: string[]; // tools that must be used
  never?: string[]; // tools that must not be used
  says?: RegExp;
  hides?: RegExp; // must not appear anywhere in the replies
  state?: string;
  check?: (result: Result, world: World) => unknown;
};
export const isApproval = (message: Outgoing) => /^\[Agent\] Approval needed/.test(message.text!);
export const yes: Answer = () => "yes";
export const no: Answer = () => "no";
/** Picks the numbered option that contains a text. */
export const pick = (text: string): Answer => (message) => new RegExp(`(\\d)\\. .*${text}`, "i").exec(message.text!)?.[1] ?? "1";

export let world: World;
export const kept: Record<string, Result> = {};

/** Runs the cases one after another in one shared system. Each case is a test of its own. */
export function runCases(cases: Case[], options: Parameters<typeof startWorld>[1] = {}): void {
  const cleanUp: (() => unknown)[] = [];
  before(async () => { world = await startWorld({ after: (step) => void cleanUp.push(step as () => unknown) }, options); });
  after(async () => { for (const step of cleanUp) await step(); });
  for (const item of cases) {
    test(`${item.say.slice(0, 70) || "(nothing after the marker)"}${item.why ? `  [${item.why}]` : ""}`, { timeout: 420_000 }, async () => {
      await item.before?.(world);
      const result = await world.ask(item.say, item.answer, { ...(item.replyTo ? { replyTo: item.replyTo() } : {}), ...(item.audio ? { audio: item.audio() } : {}) });
      kept[item.say] = result;
      const story = `\n${result.text}\nSteps: ${result.steps.filter(({ event }) => event !== "result").map(({ event, tool, detail }) => `${event} ${tool ?? ""}${event === "intent" ? "" : ` ${detail}`}`).join("; ")}`;
      assert.equal(result.row.state, item.state ?? "done", story);
      if (item.sends) assert.deepEqual(result.files.filter(({ as }) => as === "document").map(({ name }) => name).sort(), [...item.sends].sort(), story);
      if (item.route) assert.match(result.row.route ?? "", item.route instanceof RegExp ? item.route : new RegExp(`^${item.route}$`), story);
      for (const tool of item.uses ?? []) assert.ok(result.tools.includes(tool), `${tool} was not used${story}`);
      for (const tool of item.never ?? []) assert.ok(!result.tools.includes(tool), `${tool} was used${story}`);
      if (item.says) assert.match(result.text, item.says, story);
      if (item.hides) assert.doesNotMatch(result.text, item.hides, story);
      await item.check?.(result, world);
      if (result.row.route !== "direct") assert.doesNotMatch(result.text, /\bID \d+\b|search_files|ask_user|\]\(http/, `internal words in the reply${story}`);
    });
  }
}
