# Dependencies

Every direct package, pinned to an exact version (SR-08).

| Package | Version | Used for | Why it is needed |
| --- | --- | --- | --- |
| `zod` | 4.6.7 | shared, agent | Rejects invalid configuration and tool inputs; the Claude Agent SDK needs it to describe tools |
| `baileys` | 7.2.4 | bridge | Connects to WhatsApp as a linked device, without a browser |
| `@anthropic-ai/claude-agent-sdk` | 0.3.353 | agent | Runs Claude on the existing plan, with built-in tools removed and a check before each call |
| `@googleapis/gmail` | 22.2.0 | control | Google's own client, for reading sent mail and creating drafts |
| `typescript` | 7.1.2 | Development only | Checks types; Node runs TypeScript without checking it |
| `@types/node` | 26.6.12 | Development only | Describes Node's built-in functions to the type checker |

Install scripts are switched off in `.npmrc`, so a package cannot run code while it is being installed.
