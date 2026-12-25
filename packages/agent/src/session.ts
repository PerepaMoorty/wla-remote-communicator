import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSdkMcpServer, query, tool, type HookCallback, type Options } from "@anthropic-ai/claude-agent-sdk";
import { ShownError } from "@wla/shared";
import type { z } from "zod";

/** A call that must not happen. The reason goes to Claude and to the log. */
export class Refused extends Error {}

export type Check = { target: string; detail?: unknown };
export type AgentTool = {
  name: string;
  description: string;
  input: z.ZodRawShape;
  /** Runs before the tool: turns IDs into real paths, throws Refused, and says what the log should show. */
  check: (input: any) => Check | Promise<Check>;
  run: (input: any) => Promise<string>;
};
export type Guard = (toolName: string, input: any) => Promise<void>; // throws if the call may not go ahead

const SERVER = "laptop";
const DAY_AND_MORE = 90_000; // seconds. Approvals may take 24 hours, so calls must be allowed to wait longer
const PASS_ON = ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"];

export type SessionResult = { ok: boolean; text: string; tokens: number; limitedUntil?: string; problem?: string };

/**
 * One Claude session with only the given tools (decision 0001). Nothing is loaded from disk, and the hook runs before
 * every call: if it fails, crashes or times out, the call does not happen.
 */
export async function runSession(options: {
  prompt: string;
  system: string;
  model: string;
  tools: AgentTool[];
  web?: boolean;
  guard: Guard;
  afterWeb?: (toolName: string, input: any, ok: boolean) => Promise<void>;
  folder: string; // an empty working folder
  token?: string; // sign-in of the agent's own Windows account
  abort: AbortController;
  maxTurns?: number;
}): Promise<SessionResult> {
  mkdirSync(options.folder, { recursive: true });
  const webTools = options.web ? ["WebSearch", "WebFetch"] : [];
  const names = new Set([...webTools, ...options.tools.map(({ name }) => `mcp__${SERVER}__${name}`)]);
  let limitedUntil: string | undefined;
  const limited = (seconds: number | undefined) =>
    (limitedUntil = new Date(seconds ? seconds * 1000 : Date.now() + 30 * 60_000).toISOString());

  const before: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    try {
      if (!names.has(input.tool_name)) throw new Refused("This tool does not exist");
      await options.guard(input.tool_name.replace(`mcp__${SERVER}__`, ""), input.tool_input);
      return {};
    } catch (error) {
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: (error as Error).message } };
    }
  };
  const after: HookCallback = async (input) => {
    if ((input.hook_event_name === "PostToolUse" || input.hook_event_name === "PostToolUseFailure") && webTools.includes(input.tool_name)) {
      await options.afterWeb?.(input.tool_name, input.tool_input, input.hook_event_name === "PostToolUse");
    }
    return {};
  };

  const settings: Options = {
    model: options.model,
    cwd: options.folder,
    systemPrompt: options.system,
    env: {
      ...Object.fromEntries(PASS_ON.map((name) => [name, process.env[name]])),
      ...(options.token ? { CLAUDE_CODE_OAUTH_TOKEN: options.token } : {}),
      CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", // "@path" in a request stays plain text
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", // a tool that waits for my approval must not be moved aside
      CLAUDE_CODE_MAX_RETRIES: "3",
    },
    tools: webTools,
    mcpServers: {
      [SERVER]: createSdkMcpServer({
        name: SERVER,
        alwaysLoad: true,
        timeout: DAY_AND_MORE * 1000,
        tools: options.tools.map(({ name, description, input, run }) =>
          tool(name, description, input, async (given) => {
            try {
              return { content: [{ type: "text", text: await run(given) }] };
            } catch (error) {
              return { isError: true, content: [{ type: "text", text: (error as Error).message }] };
            }
          })),
      }),
    },
    strictMcpConfig: true,
    settingSources: [],
    settings: { autoMemoryEnabled: false, permissions: { deny: ["Read"] } }, // second barrier against "@path"
    extraArgs: { "disable-slash-commands": null },
    skills: [],
    allowedTools: [...names],
    permissionMode: "dontAsk",
    persistSession: false,
    maxTurns: options.maxTurns ?? 40,
    abortController: options.abort,
    hooks: {
      PreToolUse: [{ timeout: DAY_AND_MORE, onFailure: "block", hooks: [before] }],
      PostToolUse: [{ hooks: [after] }],
      PostToolUseFailure: [{ hooks: [after] }],
    },
  };

  try {
    for await (const message of query({ prompt: options.prompt, options: settings })) {
      if (message.type === "rate_limit_event" && message.rate_limit_info.status === "rejected") limited(message.rate_limit_info.resetsAt);
      // Without this, the session itself would wait for hours
      if (message.type === "system" && message.subtype === "api_retry" && message.usage_limit) {
        limited(message.usage_limit.resets_at);
        options.abort.abort();
      }
      if (message.type !== "result") continue;
      const tokens = Object.values(message.modelUsage).reduce(
        (sum, use) => sum + use.inputTokens + use.outputTokens + use.cacheReadInputTokens + use.cacheCreationInputTokens, 0);
      if (message.subtype === "success" && !message.is_error) return { ok: true, text: message.result.trim(), tokens };
      const problem = message.subtype === "success" ? message.result : message.subtype === "error_max_turns" ? "it took too many steps" : message.errors.join("; ");
      return { ok: false, text: "", tokens, limitedUntil, problem };
    }
    return { ok: false, text: "", tokens: 0, limitedUntil, problem: "Claude did not answer" };
  } catch (error) {
    return { ok: false, text: "", tokens: 0, limitedUntil, problem: error instanceof ShownError ? error.message : `Claude is not available (${(error as Error).message.slice(0, 200)})` };
  }
}

export const sessionFolder = (agentFolder: string) => join(agentFolder, "empty");
