import type { Control } from "./job-files.ts";
import { Refused, type AgentTool, type Check, type Guard } from "./session.ts";
import { checkWebAddress } from "./web.ts";

/** The five steps before every call (design section 5.5). Anything that goes wrong here stops the call. */
export const guardFor = (control: Control, requestId: string, tools: AgentTool[]): Guard => async (name, input) => {
  let target = "";
  try {
    const tool = tools.find((one) => one.name === name);
    // 1 and 2: real paths, and nothing secured
    const check = tool ? await tool.check(input) : checkWeb(name, input);
    target = check.target;
    // 3: the web needs approval once private text was read. Control asks for every other approval itself, right before it acts.
    if (!tool) {
      const { approved, comment } = await control.webAllowed({ requestId, what: target });
      if (!approved) throw new Refused(`The owner did not allow this${comment ? ` and wrote: ${comment}` : ""}`);
    }
    // 4 and 5: no saved log entry, no action
    await control.intent({ requestId, tool: name, target, detail: check.detail });
  } catch (error) {
    const reason = (error as Error).message;
    await control.blocked({ requestId, tool: name, target: target || JSON.stringify(input).slice(0, 300), reason }).catch(() => {});
    throw error;
  }
};

function checkWeb(name: string, input: any): Check {
  if (name === "WebFetch") return { target: `open ${checkWebAddress(String(input.url))}`, detail: { question: input.prompt } };
  if (name === "WebSearch") return { target: `search for "${input.query}"` };
  throw new Refused("This tool does not exist");
}
