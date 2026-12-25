# Dependencies

Every direct package, pinned to an exact version (SR-08).

| Package | Version | Used for | Why it is needed |
| --- | --- | --- | --- |
| `zod` | 4.6.7 | shared, agent | Rejects invalid configuration and tool inputs; the Claude Agent SDK needs it to describe tools |
| `typescript` | 7.1.2 | Development only | Checks types; Node runs TypeScript without checking it |
| `@types/node` | 26.6.12 | Development only | Describes Node's built-in functions to the type checker |
