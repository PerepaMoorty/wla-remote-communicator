# 0001: Limiting Claude to web tools and our own tools

**Date:** 25 December 2026
**Answers:** M0 question 3
**Status:** Accepted. Running under a separate Windows account is still to be tested.

## Answer

Yes, with the settings below. Claude then has only `WebSearch`, `WebFetch` and the project's own tools.

Tested with Claude Agent SDK 0.3.353 and Claude Haiku 5.5, on the existing Claude plan.

## Required settings

| Setting | Why |
| --- | --- |
| `tools: ["WebSearch", "WebFetch"]` | Removes every other built-in tool |
| `strictMcpConfig: true` | Ignores tool servers and connectors set up elsewhere |
| `settingSources: []` | Ignores settings files and `CLAUDE.md` |
| `settings.autoMemoryEnabled: false` | No memory carried between requests |
| `permissionMode: "dontAsk"` with `allowedTools` | Refuses anything not listed |
| Hook with `onFailure: "block"` | Without it, a hook that crashes lets the tool run |
| `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` | Keeps `@path` in a request as plain text |
| `settings.permissions.deny: ["Read"]` | Second barrier against `@path` |
| `disable-slash-commands` | A request such as `/config` cannot run a command |
| `persistSession: false` | No session history is saved |
| A short `env` list | The process does not inherit unrelated variables |

## What the tests found

- **`@path` in a request pulled in the file without any tool call**, so the hook and log never saw it. Removing the Read tool did not stop this. The two settings above each did.
- A hook that denied, crashed or hung stopped the tool. With the default `onFailure`, a crash let it run.
- Claude could not read a decoy file, run a shell command, or open a `file://` or local web address.

## Consequences

- These cases become security tests in M2 and are repeated whenever the SDK version changes.
- A request that starts with `/` gets an error instead of an answer, so the agent must put its own text before each request.
- Seven plugins built into the SDK still load. They add no tools.
- Windows permissions remain the main barrier. These settings are the second.
